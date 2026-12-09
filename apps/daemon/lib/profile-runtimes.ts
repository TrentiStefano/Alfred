import { join } from "node:path";
import type { AgentRuntime } from "./agent-runtime.ts";
import {
  MAIN_AGENT_ID,
  openAgentDefinitions,
  subagentsDir,
  type AgentDefinitionsOptions,
  type ProfileAgent,
} from "./agent-config.ts";
import { environmentSpec, type AgentEnvironment, type EnvironmentHost } from "./environment.ts";
import { openProfiles, type ProfileAccess, type ProfileStoreOptions } from "./profiles.ts";
import { TOOL_CATALOG, agentHasTool } from "./tool-catalog.ts";

export interface ProfileRuntimesOptions extends ProfileStoreOptions, AgentDefinitionsOptions {
  /**
   * Opens the Environment of each Agent with Connectors the daemon installs (`enabledConnectors`).
   * Without it, no Agent gets Connectors.
   */
  environments?: EnvironmentHost;
}

/** The catalog Tools an Agent has, from the Modules and Connectors it names. */
function agentToolsOf(agent: ProfileAgent): string[] {
  return TOOL_CATALOG.filter((tool) => agentHasTool(agent.definition, tool)).map(
    (tool) => tool.name,
  );
}

/** Where an Agent's Harness keeps its SQLite file. The Owner's Main Agent keeps the legacy path. */
function sqlitePathOf(dataDir: string, profileId: string, agentId: string): string {
  if (agentId !== MAIN_AGENT_ID) return join(subagentsDir(dataDir, profileId), `${agentId}.sqlite`);
  return profileId === "owner"
    ? join(dataDir, "main.sqlite")
    : join(dataDir, "profiles", profileId, "main.sqlite");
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
    owner: boolean,
    profileId: string,
    store: ReturnType<typeof openProfiles>,
    agent: ProfileAgent,
    /** The Agent's own Environment, when it has Connectors the daemon installs. */
    environment: AgentEnvironment | undefined,
  ) => Promise<AgentRuntime>,
  options: ProfileRuntimesOptions = {},
): ProfileAccess {
  const definitions = openAgentDefinitions(dataDir, options);
  const store = openProfiles(join(dataDir, "profiles.sqlite"), options);
  const runtimes = new Map<string, Promise<AgentRuntime>>();
  const environments = new Map<string, AgentEnvironment>();
  const enabledConnectors = options.enabledConnectors ?? [];

  /** A new Environment for an Agent with installed Connectors; two Agents never share one. */
  function openEnvironment(profileId: string, agent: ProfileAgent): AgentEnvironment | undefined {
    const connectors = agent.definition.connectors.filter((name) =>
      enabledConnectors.includes(name),
    );
    if (connectors.length === 0 || options.environments === undefined) return undefined;
    return options.environments.open(environmentSpec(profileId, agent.id, connectors));
  }

  /** Close the Environment of the Agent at `key`, if it has one. */
  async function closeEnvironment(key: string): Promise<void> {
    const environment = environments.get(key);
    environments.delete(key);
    await environment?.close();
  }

  function runtimeFor(profileId: string, agentId: string = MAIN_AGENT_ID): Promise<AgentRuntime> {
    const key = `${profileId}/${agentId}`;
    const existing = runtimes.get(key);
    if (existing !== undefined) return existing;
    let pending: Promise<AgentRuntime>;
    try {
      const agent = definitions.agentsOf(profileId).find((candidate) => candidate.id === agentId);
      if (agent === undefined) {
        return Promise.reject(new Error(`Profile has no Agent "${agentId}".`));
      }
      const environment = openEnvironment(profileId, agent);
      if (environment !== undefined) environments.set(key, environment);
      pending = createRuntime(
        sqlitePathOf(dataDir, profileId, agentId),
        profileId === "owner",
        profileId,
        store,
        agent,
        environment,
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

  return {
    store,
    runtimeFor,
    agentsOf: (profileId) =>
      definitions.agentsOf(profileId).map((agent) => ({
        id: agent.id,
        kind: agent.kind,
        name: agent.definition.name,
        description: agent.definition.description,
        threadId: agent.threadId,
        tools: agentToolsOf(agent),
      })),
    waitForIdle: async () => {
      const current = [...runtimes.values()];
      for (const pending of current) {
        const runtime = await pending.catch(() => undefined);
        await runtime?.waitForIdle?.();
      }
    },
    close: async () => {
      try {
        await Promise.all(
          [...runtimes.values()].map(async (pending) => {
            const runtime = await pending.catch(() => undefined);
            await runtime?.close?.();
          }),
        );
        await Promise.all([...environments.keys()].map((key) => closeEnvironment(key)));
      } finally {
        store.close();
      }
    },
  };
}
