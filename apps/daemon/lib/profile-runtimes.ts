import { join } from "node:path";
import type { AgentRuntime } from "./agent-runtime.ts";
import {
  MAIN_AGENT_ID,
  openAgentDefinitions,
  subagentsDir,
  type AgentDefinitionsOptions,
  type ProfileAgent,
} from "./agent-config.ts";
import { openProfiles, type ProfileAccess, type ProfileStoreOptions } from "./profiles.ts";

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
    agent: ProfileAgent,
  ) => Promise<AgentRuntime>,
  options: ProfileRuntimesOptions = {},
): ProfileAccess {
  const definitions = openAgentDefinitions(dataDir, options);
  const store = openProfiles(join(dataDir, "profiles.sqlite"), options);
  const runtimes = new Map<string, Promise<AgentRuntime>>();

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
      pending = createRuntime(
        sqlitePathOf(dataDir, profileId, agentId),
        profileId === "owner",
        profileId,
        store,
        agent,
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
    agentsOf: (profileId) =>
      definitions.agentsOf(profileId).map((agent) => ({
        id: agent.id,
        kind: agent.kind,
        name: agent.definition.name,
        description: agent.definition.description,
        threadId: agent.threadId,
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
      } finally {
        store.close();
      }
    },
  };
}
