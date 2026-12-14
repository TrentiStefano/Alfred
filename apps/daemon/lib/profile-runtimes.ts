import { join } from "node:path";
import { DEFAULT_MAIN_THREAD_ID, type ConnectorListing } from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";
import {
  MAIN_AGENT_ID,
  OWNER_ID,
  agentSqlitePath,
  openAgentDefinitions,
  profileDir,
  type AgentDefinitionsOptions,
  type ProfileAgent,
} from "./agent-config.ts";
import {
  delegatedThreadId,
  delegationOutcome,
  type DelegateTarget,
  type Delegation,
} from "./delegation.ts";
import { environmentSpec, type AgentEnvironment, type EnvironmentHost } from "./environment.ts";
import { syncAttachmentMount } from "./attachment-mount.ts";
import { openAttachments, type AttachmentReader, type AttachmentStore } from "./attachments.ts";
import {
  openProfiles,
  type AgentListing,
  type ConnectorsView,
  type ProfileAccess,
  type ProfileStoreOptions,
} from "./profiles.ts";
import type { ConnectorAdmin } from "./connectors-config.ts";
import type { ConnectorAttachments } from "./paperless-tools.ts";
import type { ConnectorAccess, ConnectorExtension, RemoteConnectors } from "./remote-connectors.ts";
import { SEARXNG_SEARCH_TOOL, agentHasTool, type ToolCatalog } from "./tool-catalog.ts";
import { REAL_CLOCK, type ConnectorClock } from "./remote-connectors.ts";
import { createAttachmentEventSource } from "./alfred-events.ts";
import { createTriggerScheduler } from "./trigger-scheduler.ts";
import { createTriggerManager, type TriggerManager } from "./trigger-manage.ts";
import { TRIGGER_TOOL_NAMES } from "./trigger-tools.ts";
import { hostTimeZone } from "./trigger-schedule.ts";
import { createEventDirectory, createPollSource, type EventSource } from "./trigger-events.ts";
import type { NamedEvents } from "./named-events.ts";
import { createWebhookSource } from "./trigger-webhooks.ts";
import type { SecretStore } from "@alfred/plugin-sdk";

export interface ProfileRuntimesOptions extends ProfileStoreOptions, AgentDefinitionsOptions {
  /**
   * Opens the Environment of each Agent with Connectors the daemon installs (`enabledConnectors`).
   * Without it, no Agent gets Connectors.
   */
  environments?: EnvironmentHost;
  /** The remote Connectors the Owner configured; each Agent gets the ones it may use. */
  remoteConnectors?: RemoteConnectors;
  /** Writes the Owner's Connector changes (Settings → Connectors); without it they are refused. */
  connectorAdmin?: ConnectorAdmin;
  /** The clock and time zone Triggers run by; the real clock and the host's time zone by default. */
  triggers?: {
    clock?: ConnectorClock;
    timeZone?: string;
    /** Event sources besides polling, such as a stream; tests may add a fake one. */
    sources?: readonly EventSource[];
    /** The named events of known servers; tests may replace them. */
    namedEvents?: NamedEvents;
    /** Where webhook Triggers keep their tokens; without it, webhook Triggers are refused. */
    secrets?: SecretStore;
  };
}

/**
 * The catalog Tools an Agent has, from the Modules and built-in Connectors it names, then the
 * remote Connector Tools it may use.
 */
function agentToolsOf(
  catalog: ToolCatalog,
  agent: ProfileAgent,
  remoteTools: readonly string[],
): string[] {
  return [
    ...catalog
      .all()
      .filter((tool) => agentHasTool(agent.definition, tool))
      .map((tool) => tool.name),
    // Only a Main Agent manages Triggers.
    ...(agent.kind === "main" ? TRIGGER_TOOL_NAMES : []),
    ...remoteTools,
  ];
}

/** Who an Agent is, as a remote Connector decides whether it may use it. */
function accessOf(
  profileId: string,
  agent: ProfileAgent,
  usernameOf: (profileId: string) => string | undefined,
): ConnectorAccess {
  const named = agent.definition.remoteConnectors ?? [];
  return {
    username: usernameOf(profileId) ?? "",
    owner: profileId === OWNER_ID,
    // A Main Agent that names no remote Connector gets all its Profile may use; others, only those named.
    ...(agent.kind === "main" && named.length === 0 ? {} : { only: named }),
  };
}

/**
 * An Agent as its runtime is built: a Main Agent also gets its way to the Profile's Subagents, and
 * any Agent the remote Connector Tools it may use.
 */
export type RuntimeAgent = ProfileAgent & {
  delegation?: Delegation;
  /** A Main Agent's way to manage its Profile's Triggers with its `trigger_*` Tools. */
  triggerManager?: TriggerManager;
  connectorTools?: readonly ConnectorExtension[];
  /** What the Agent may have now and when that changes, for runtimes built before a change. */
  currentConnectorTools?: () => readonly ConnectorExtension[];
  onConnectorToolsChange?: (listener: () => void) => () => void;
  /**
   * The Tools Connectors add for Attachments (filing one into Paperless, fetching a document as
   * one): built by the runtime, which knows its Attachments and Threads.
   */
  connectorAttachmentTools?: (attachments: ConnectorAttachments) => readonly ConnectorExtension[];
};

/** The Subagents a Profile's Main Agent may delegate to: all but those that share `never`. */
function delegateTargets(agents: readonly ProfileAgent[]): DelegateTarget[] {
  return agents.flatMap((agent) => {
    const share = agent.definition.shareWithMainAgent;
    if (agent.kind !== "sub" || share === "never") return [];
    return [
      {
        id: agent.id,
        name: agent.definition.name,
        description: agent.definition.description,
        share,
      },
    ];
  });
}

/**
 * Every Agent of every Profile gets its own Harness and SQLite file (ADR 0001), opened on first use.
 * Subagent definitions are read here, once: an invalid file throws, naming it, so the daemon does
 * not start.
 */
export function openProfileRuntimes(
  dataDir: string,
  createRuntime: (
    sqlitePath: string,
    profileId: string,
    store: ReturnType<typeof openProfiles>,
    agent: RuntimeAgent,
    /** The Agent's own Environment, when it has Connectors the daemon installs. */
    environment: AgentEnvironment | undefined,
    /** Every Profile's Attachments; the Agent reaches only its own Profile's. */
    attachments: AttachmentStore,
  ) => Promise<AgentRuntime>,
  options: ProfileRuntimesOptions = {},
): ProfileAccess {
  const definitions = openAgentDefinitions(dataDir, {
    ...options,
    remoteConnectorIds: options.remoteConnectors?.configs().map((config) => config.id) ?? [],
  });
  const store = openProfiles(join(dataDir, "profiles.sqlite"), options);
  const attachments = openAttachments(
    dataDir,
    options.now === undefined ? {} : { now: options.now },
  );
  const runtimes = new Map<string, Promise<AgentRuntime>>();
  const environments = new Map<string, AgentEnvironment>();
  /** Each open Environment's Attachments folder, kept to what its Agent may read. */
  const mounts = new Map<string, { profileId: string; dir: string; reader: AttachmentReader }>();
  const stopSyncing = attachments.onChange((changed) => {
    for (const mount of mounts.values()) {
      if (mount.profileId === changed) {
        syncAttachmentMount(mount.dir, attachments, mount.profileId, mount.reader);
      }
    }
  });
  const enabledConnectors = options.enabledConnectors ?? [];

  /** A new Environment for an Agent with installed Connectors; two Agents never share one. */
  function openEnvironment(profileId: string, agent: ProfileAgent): AgentEnvironment | undefined {
    const connectors = agent.definition.connectors.filter((name) =>
      enabledConnectors.includes(name),
    );
    if (connectors.length === 0 || options.environments === undefined) return undefined;
    const mount = {
      dir: join(profileDir(dataDir, profileId), "environments", agent.id, "attachments"),
      reader: { agentId: agent.id, isMain: agent.kind === "main" },
    };
    syncAttachmentMount(mount.dir, attachments, profileId, mount.reader);
    mounts.set(`${profileId}/${agent.id}`, { profileId, ...mount });
    return options.environments.open({
      ...environmentSpec(profileId, agent.id, connectors),
      attachmentsDir: mount.dir,
    });
  }

  /** Close the Environment of the Agent at `key`, if it has one. */
  async function closeEnvironment(key: string): Promise<void> {
    const environment = environments.get(key);
    environments.delete(key);
    mounts.delete(key);
    await environment?.close();
  }

  /**
   * Delegation crosses Harnesses: the question goes into the Subagent's delegated Thread, and once it
   * settles the Main Agent's parked `delegate` call is signalled with the outcome. Only the Profile's
   * own Subagents are reachable. Each Subagent answers one delegated question at a time: its delegated
   * Thread queues the rest. Questions to different Subagents run at once, each in its own Harness.
   */
  function delegationOf(profileId: string, agents: readonly ProfileAgent[]): Delegation {
    const subagents = delegateTargets(agents);
    return {
      subagents,
      subagentName(agentId) {
        return (
          store.agentAppearance(profileId, agentId)?.name ??
          subagents.find((candidate) => candidate.id === agentId)?.name
        );
      },
      async ask(request) {
        const target = subagents.find((candidate) => candidate.id === request.agentId);
        if (target === undefined) throw new Error(`There is no Subagent "${request.agentId}".`);
        const runtime = await runtimeFor(profileId, target.id);
        if (runtime.delegate === undefined) {
          throw new Error(`${target.name} cannot take delegated questions.`);
        }
        const ids = request.attachments ?? [];
        // The Subagent may read what it is asked about, from now on.
        if (ids.length > 0) attachments.grant(profileId, target.id, ids);
        const { settled } = await runtime.delegate({
          threadId: delegatedThreadId(target.id, request.fromThreadId),
          requestId: request.requestId,
          ...(request.question !== undefined ? { question: request.question } : {}),
          ...(ids.length > 0 ? { attachments: attachments.forMessage(profileId, ids) } : {}),
        });
        // A wait cut short by a shutdown signals nothing: the call stays parked for the next start.
        void settled
          .then(async (answer) => {
            const main = await runtimeFor(profileId, MAIN_AGENT_ID);
            await main.settleDelegation?.(request.taskId, delegationOutcome(target, answer));
          })
          .catch(() => undefined);
      },
      async cancel(request) {
        if (!subagents.some((candidate) => candidate.id === request.agentId)) return;
        const runtime = await runtimeFor(profileId, request.agentId);
        await runtime.cancelDelegation?.({
          threadId: delegatedThreadId(request.agentId, request.fromThreadId),
          requestId: request.requestId,
        });
      },
    };
  }

  function runtimeFor(profileId: string, agentId: string = MAIN_AGENT_ID): Promise<AgentRuntime> {
    const key = `${profileId}/${agentId}`;
    const existing = runtimes.get(key);
    if (existing !== undefined) return existing;
    let pending: Promise<AgentRuntime>;
    try {
      const agents = definitions.agentsOf(profileId);
      const agent = agents.find((candidate) => candidate.id === agentId);
      if (agent === undefined) {
        return Promise.reject(new Error(`Profile has no Agent "${agentId}".`));
      }
      const environment = openEnvironment(profileId, agent);
      if (environment !== undefined) environments.set(key, environment);
      pending = createRuntime(
        agentSqlitePath(dataDir, profileId, agentId),
        profileId,
        store,
        {
          ...agent,
          ...(agent.kind === "main"
            ? { delegation: delegationOf(profileId, agents), triggerManager }
            : {}),
          ...(options.remoteConnectors === undefined
            ? {}
            : {
                connectorTools: options.remoteConnectors.extensionsFor(
                  accessOf(profileId, agent, (id) => store.usernameOf(id)),
                ),
                currentConnectorTools: () =>
                  options.remoteConnectors?.extensionsFor(
                    accessOf(profileId, agent, (id) => store.usernameOf(id)),
                  ) ?? [],
                onConnectorToolsChange: (listener: () => void) =>
                  options.remoteConnectors?.onToolsChange(listener) ?? (() => undefined),
                connectorAttachmentTools: (host: ConnectorAttachments) =>
                  options.remoteConnectors?.attachmentExtensionsFor(
                    accessOf(profileId, agent, (id) => store.usernameOf(id)),
                    host,
                  ) ?? [],
              }),
        },
        environment,
        attachments,
      );
    } catch (error) {
      void closeEnvironment(key).catch(() => undefined);
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    runtimes.set(key, pending);
    void pending.catch(async () => {
      runtimes.delete(key);
      await closeEnvironment(key).catch(() => undefined);
    });
    return pending;
  }

  function agentsOf(profileId: string): AgentListing[] {
    const agents = definitions.agentsOf(profileId);
    const delegable = new Set(delegateTargets(agents).map((target) => target.id));
    return agents.map((agent) => ({
      id: agent.id,
      kind: agent.kind,
      name: agent.definition.name,
      description: agent.definition.description,
      threadId: agent.threadId,
      tools: agentToolsOf(
        store.approvals.catalog,
        agent,
        options.remoteConnectors?.toolNamesFor(
          accessOf(profileId, agent, (id) => store.usernameOf(id)),
        ) ?? [],
      ),
      // The Main Agent has one Thread, so each Subagent it may ask has one delegated Thread.
      ...(delegable.has(agent.id)
        ? { delegatedThreadId: delegatedThreadId(agent.id, DEFAULT_MAIN_THREAD_ID) }
        : {}),
    }));
  }

  /** The Connectors page: the built-in SearXNG row, then each remote Connector. */
  const connectorsView: ConnectorsView = {
    list() {
      const catalog = store.approvals.catalog;
      const baselines = new Map(
        store.approvals.toolRules(OWNER_ID).map((rules) => [rules.tool, rules.baseline]),
      );
      const searxng = SEARXNG_SEARCH_TOOL.source.name;
      const builtIn: ConnectorListing = {
        id: "searxng",
        name: searxng,
        status: enabledConnectors.includes(searxng) ? "connected" : "not_enabled",
        builtIn: true,
        toolCount: catalog.all().filter((tool) => tool.source.name === searxng).length,
        unclassifiedCount: 0,
        hasSecret: false,
        profiles: [],
      };
      const remote = (options.remoteConnectors?.states() ?? []).map((state): ConnectorListing => ({
        id: state.config.id,
        name: state.config.name,
        url: state.config.url,
        status: state.status,
        builtIn: false,
        toolCount: state.toolNames.length,
        unclassifiedCount: state.toolNames.filter((name) => baselines.get(name) === null).length,
        hasSecret: state.config.secret !== undefined,
        profiles: state.config.profiles,
      }));
      return {
        connectors: [builtIn, ...remote],
        configError: options.remoteConnectors?.configError() ?? null,
      };
    },
  };

  const reportTriggerError = (error: unknown) => {
    process.stderr.write(
      `alfred-daemon could not run a Trigger: ${error instanceof Error ? error.message : String(error)}
`,
    );
  };
  /** What an Agent of a Profile may reach through Connectors, as a Trigger's events see it. */
  const connectorAccessOf = (profileId: string, agentId: string): ConnectorAccess | undefined => {
    const agent = definitions.agentsOf(profileId).find((candidate) => candidate.id === agentId);
    return agent === undefined
      ? undefined
      : accessOf(profileId, agent, (id) => store.usernameOf(id));
  };
  const remote = options.remoteConnectors;
  const pollSource =
    remote === undefined
      ? undefined
      : createPollSource({
          store: store.triggers,
          connectors: remote,
          accessFor: (trigger) => connectorAccessOf(trigger.profileId, trigger.agentId),
          clock: options.triggers?.clock ?? REAL_CLOCK,
          ...(options.triggers?.namedEvents === undefined
            ? {}
            : { namedEvents: options.triggers.namedEvents }),
          onError: reportTriggerError,
        });
  const eventDirectory =
    remote === undefined
      ? undefined
      : createEventDirectory({
          connectors: remote,
          accessFor: (profileId, agentId = MAIN_AGENT_ID) => connectorAccessOf(profileId, agentId),
          ...(options.triggers?.namedEvents === undefined
            ? {}
            : { namedEvents: options.triggers.namedEvents }),
        });
  const webhookSource =
    options.triggers?.secrets === undefined
      ? undefined
      : createWebhookSource({ secrets: options.triggers.secrets });
  const triggers = createTriggerScheduler({
    store: store.triggers,
    approvals: store.approvals,
    followUps: store.followUps,
    runtimeFor,
    hasAgent: (profileId, agentId) => agentsOf(profileId).some((agent) => agent.id === agentId),
    clock: options.triggers?.clock ?? REAL_CLOCK,
    timeZone: options.triggers?.timeZone ?? hostTimeZone(),
    sources: [
      ...(pollSource === undefined ? [] : [pollSource]),
      createAttachmentEventSource({
        attachments,
        store: store.triggers,
        onError: reportTriggerError,
      }),
      ...(webhookSource === undefined ? [] : [webhookSource]),
      ...(options.triggers?.sources ?? []),
    ],
    onError: reportTriggerError,
  });

  const triggerManager = createTriggerManager({
    store,
    agentsOf,
    triggers,
    triggerClock: options.triggers?.clock ?? REAL_CLOCK,
    ...(eventDirectory === undefined || pollSource === undefined
      ? {}
      : { triggerEvents: { directory: eventDirectory, baseline: (t) => pollSource.baseline(t) } }),
  });

  return {
    store,
    attachments,
    triggers,
    ...(eventDirectory === undefined || pollSource === undefined
      ? {}
      : { triggerEvents: { directory: eventDirectory, baseline: (t) => pollSource.baseline(t) } }),
    ...(webhookSource === undefined ? {} : { triggerWebhooks: webhookSource }),
    triggerClock: options.triggers?.clock ?? REAL_CLOCK,
    connectors: connectorsView,
    subagentsNaming: (id) => definitions.subagentsNaming(id),
    ...(options.connectorAdmin === undefined ? {} : { connectorAdmin: options.connectorAdmin }),
    runtimeFor,
    agentsOf,
    agentOfThread: (profileId, threadId) => {
      const agents = agentsOf(profileId);
      const trigger = store.triggers.byThread(profileId, threadId);
      if (trigger !== undefined) {
        const agent = agents.find((candidate) => candidate.id === trigger.agentId);
        return agent === undefined ? undefined : { agent, trigger: true };
      }
      const agent = agents.find(
        (candidate) => candidate.threadId === threadId || candidate.delegatedThreadId === threadId,
      );
      if (agent === undefined) return undefined;
      const delegatedFrom =
        agent.delegatedThreadId === threadId
          ? agents.find((candidate) => candidate.kind === "main")?.threadId
          : undefined;
      return { agent, ...(delegatedFrom !== undefined ? { delegatedFrom } : {}) };
    },
    waitForIdle: async () => {
      const current = [...runtimes.values()];
      for (const pending of current) {
        const runtime = await pending.catch(() => undefined);
        await runtime?.waitForIdle?.();
      }
    },
    close: async () => {
      triggers.stop();
      try {
        await Promise.all(
          [...runtimes.values()].map(async (pending) => {
            const runtime = await pending.catch(() => undefined);
            await runtime?.close?.();
          }),
        );
        await Promise.all([...environments.keys()].map((key) => closeEnvironment(key)));
      } finally {
        stopSyncing();
        attachments.close();
        store.close();
      }
    },
  };
}
