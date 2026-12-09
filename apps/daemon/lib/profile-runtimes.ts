import { join } from "node:path";
import { DEFAULT_MAIN_THREAD_ID } from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";
import {
  MAIN_AGENT_ID,
  openAgentDefinitions,
  subagentsDir,
  type AgentDefinitionsOptions,
  type ProfileAgent,
} from "./agent-config.ts";
import {
  delegatedThreadId,
  delegationOutcome,
  type DelegateTarget,
  type Delegation,
} from "./delegation.ts";
import { openProfiles, type ProfileAccess, type ProfileStoreOptions } from "./profiles.ts";

/** An Agent as its runtime is built: a Main Agent also gets its way to the Profile's Subagents. */
export type RuntimeAgent = ProfileAgent & { delegation?: Delegation };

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

export interface ProfileRuntimesOptions extends ProfileStoreOptions, AgentDefinitionsOptions {}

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
    agent: RuntimeAgent,
  ) => Promise<AgentRuntime>,
  options: ProfileRuntimesOptions = {},
): ProfileAccess {
  const definitions = openAgentDefinitions(dataDir, options);
  const store = openProfiles(join(dataDir, "profiles.sqlite"), options);
  const runtimes = new Map<string, Promise<AgentRuntime>>();

  /**
   * Delegation crosses Harnesses: the question goes into the Subagent's delegated Thread, and once it
   * settles the Main Agent's parked `delegate` call is signalled with the outcome. Only the Profile's
   * own Subagents are reachable.
   */
  function delegationOf(profileId: string, agents: readonly ProfileAgent[]): Delegation {
    const subagents = delegateTargets(agents);
    return {
      subagents,
      async ask(request) {
        const target = subagents.find((candidate) => candidate.id === request.agentId);
        if (target === undefined) throw new Error(`There is no Subagent "${request.agentId}".`);
        const runtime = await runtimeFor(profileId, target.id);
        if (runtime.delegate === undefined) {
          throw new Error(`${target.name} cannot take delegated questions.`);
        }
        const { settled } = await runtime.delegate({
          threadId: delegatedThreadId(target.id, request.fromThreadId),
          requestId: request.requestId,
          question: request.question,
        });
        // A wait cut short by a shutdown signals nothing: the call stays parked for the next start.
        void settled
          .then(async (answer) => {
            const main = await runtimeFor(profileId, MAIN_AGENT_ID);
            await main.settleDelegation?.(request.taskId, delegationOutcome(target, answer));
          })
          .catch(() => undefined);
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
      pending = createRuntime(
        sqlitePathOf(dataDir, profileId, agentId),
        profileId === "owner",
        profileId,
        store,
        agent.kind === "main" ? { ...agent, delegation: delegationOf(profileId, agents) } : agent,
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    runtimes.set(key, pending);
    void pending.catch(() => runtimes.delete(key));
    return pending;
  }

  return {
    store,
    runtimeFor,
    agentsOf: (profileId) => {
      const agents = definitions.agentsOf(profileId);
      const delegable = new Set(delegateTargets(agents).map((target) => target.id));
      return agents.map((agent) => ({
        id: agent.id,
        kind: agent.kind,
        name: agent.definition.name,
        description: agent.definition.description,
        threadId: agent.threadId,
        // The Main Agent has one Thread, so each Subagent it may ask has one delegated Thread.
        ...(delegable.has(agent.id)
          ? { delegatedThreadId: delegatedThreadId(agent.id, DEFAULT_MAIN_THREAD_ID) }
          : {}),
      }));
    },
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
      } finally {
        store.close();
      }
    },
  };
}
