import type { IncomingMessage } from "node:http";
import {
  TriggerCreateRequestSchema,
  TriggerUpdateRequestSchema,
  type Trigger,
  type TriggerRun,
} from "@alfred/protocol";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import type { StoredTrigger, StoredTriggerRun } from "./triggers.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link triggersHttp} serves. */
export function isTriggersPath(path: string): boolean {
  return path === "/auth/triggers" || path.startsWith("/auth/triggers/");
}

/** A run as its Profile sees it, without the daemon's own bookkeeping. */
function publicRun(run: StoredTriggerRun): TriggerRun {
  return {
    id: run.id,
    triggerId: run.triggerId,
    reason: run.reason,
    ...(run.scheduledFor === undefined ? {} : { scheduledFor: run.scheduledFor }),
    startedAt: run.startedAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    status: run.status,
    ...(run.error === undefined ? {} : { error: run.error }),
  };
}

/**
 * Each Profile's own Triggers; another Profile's, the Owner's included, are never found:
 * - `GET /auth/triggers` lists them, and `POST /auth/triggers` adds one for one of its Agents;
 * - `PATCH /auth/triggers/:id` changes any of its fields, and pauses or resumes it with `paused`;
 * - `DELETE /auth/triggers/:id` stops one for good, keeping its Thread;
 * - `POST /auth/triggers/:id/run` starts a run now;
 * - `GET /auth/triggers/:id/runs` lists its runs, newest first.
 */
export function triggersHttp(
  profiles: Pick<ProfileAccess, "store" | "agentsOf" | "triggers" | "triggerClock">,
) {
  const { store } = profiles;
  const now = () => profiles.triggerClock?.now() ?? Date.now();

  function shown(trigger: StoredTrigger): Trigger {
    const agent = profiles.agentsOf(trigger.profileId).find((a) => a.id === trigger.agentId);
    const appearance = store.agentAppearance(trigger.profileId, trigger.agentId);
    const next = profiles.triggers?.nextRunAt(trigger);
    const lastRun = store.triggers.runs(trigger.id)[0];
    return {
      id: trigger.id,
      name: trigger.name,
      agentId: trigger.agentId,
      agentName: appearance?.name ?? agent?.name ?? trigger.agentId,
      instructions: trigger.instructions,
      schedule: trigger.schedule,
      paused: trigger.paused,
      finished: profiles.triggers?.finished(trigger) ?? false,
      notify: trigger.notify,
      showContent: trigger.showContent,
      threadId: trigger.threadId,
      nextRunAt: next === undefined ? null : new Date(next).toISOString(),
      lastRun: lastRun === undefined ? null : publicRun(lastRun),
      createdAt: new Date(trigger.createdAt).toISOString(),
      updatedAt: new Date(trigger.updatedAt).toISOString(),
    };
  }

  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    const profileId = identity.id;
    const method = req.method ?? "GET";

    if (path === "/auth/triggers") {
      if (method === "GET") {
        reply(200, { triggers: store.triggers.list(profileId).map(shown) });
        return;
      }
      if (method === "POST") {
        const parsed = TriggerCreateRequestSchema.safeParse(await readJson(req));
        if (!parsed.success) {
          reply(400, { error: "invalid_request" });
          return;
        }
        if (!profiles.agentsOf(profileId).some((agent) => agent.id === parsed.data.agentId)) {
          reply(400, { error: "unknown_agent" });
          return;
        }
        reply(201, shown(store.triggers.create(profileId, parsed.data, now())));
        return;
      }
      reply(405, { error: "method_not_allowed" });
      return;
    }

    const match = /^\/auth\/triggers\/([^/]+)(\/run|\/runs)?$/.exec(path);
    const trigger = match?.[1] === undefined ? undefined : store.triggers.get(profileId, match[1]);
    if (match === null || trigger === undefined || trigger.deleted) {
      reply(404, { error: "not_found" });
      return;
    }
    const action = match[2];
    if (action === undefined && method === "DELETE") {
      store.triggers.remove(profileId, trigger.id, now());
      reply(200, { id: trigger.id });
      return;
    }
    if (action === undefined && method === "PATCH") {
      const parsed = TriggerUpdateRequestSchema.safeParse(await readJson(req));
      if (!parsed.success) {
        reply(400, { error: "invalid_request" });
        return;
      }
      const { agentId } = parsed.data;
      if (agentId !== undefined && !profiles.agentsOf(profileId).some((a) => a.id === agentId)) {
        reply(400, { error: "unknown_agent" });
        return;
      }
      const updated = store.triggers.update(profileId, trigger.id, parsed.data, now());
      if (updated === undefined) {
        reply(404, { error: "not_found" });
        return;
      }
      reply(200, shown(updated));
      return;
    }
    if (action === "/run" && method === "POST") {
      if (trigger.paused) {
        reply(409, { error: "paused" });
        return;
      }
      const run = await profiles.triggers?.runNow(trigger);
      if (run === undefined) {
        reply(409, { error: "preparing_update" });
        return;
      }
      reply(202, publicRun(store.triggers.run(run.id) as StoredTriggerRun));
      return;
    }
    if (action === "/runs" && method === "GET") {
      reply(200, { runs: store.triggers.runs(trigger.id).map(publicRun) });
      return;
    }
    reply(405, { error: "method_not_allowed" });
  };
}
