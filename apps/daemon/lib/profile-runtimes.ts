import { join } from "node:path";
import type { AgentRuntime } from "./agent-runtime.ts";
import { openProfiles, type ProfileAccess, type ProfileStoreOptions } from "./profiles.ts";

/** The Owner keeps the legacy database path. Other Profiles get separate Harnesses. */
export function openProfileRuntimes(
  dataDir: string,
  createRuntime: (
    sqlitePath: string,
    owner: boolean,
    profileId: string,
    store: ReturnType<typeof openProfiles>,
  ) => Promise<AgentRuntime>,
  options: ProfileStoreOptions = {},
): ProfileAccess {
  const store = openProfiles(join(dataDir, "profiles.sqlite"), options);
  const runtimes = new Map<string, Promise<AgentRuntime>>();

  function runtimeFor(id: string): Promise<AgentRuntime> {
    const existing = runtimes.get(id);
    if (existing !== undefined) return existing;
    const owner = id === "owner";
    const path = owner
      ? join(dataDir, "main.sqlite")
      : join(dataDir, "profiles", id, "main.sqlite");
    const pending = createRuntime(path, owner, id, store);
    runtimes.set(id, pending);
    void pending.catch(() => runtimes.delete(id));
    return pending;
  }

  return {
    store,
    runtimeFor,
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
