import type { IncomingMessage } from "node:http";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import { createTriggerManager, publicRun } from "./trigger-manage.ts";
import type { StoredTriggerRun } from "./triggers.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link triggersHttp} serves. */
export function isTriggersPath(path: string): boolean {
  return (
    path === "/auth/triggers" ||
    path.startsWith("/auth/triggers/") ||
    path === "/auth/trigger-events"
  );
}

/**
 * Each Profile's own Triggers; another Profile's, the Owner's included, are never found:
 * - `GET /auth/trigger-events` lists the named Connector events it may pick;
 * - `GET /auth/triggers` lists them, and `POST /auth/triggers` adds one for one of its Agents;
 * - `PATCH /auth/triggers/:id` changes any of its fields, and pauses or resumes it with `paused`;
 * - `DELETE /auth/triggers/:id` stops one for good, keeping its Thread;
 * - `POST /auth/triggers/:id/run` starts a run now;
 * - `POST /auth/triggers/:id/webhook-token` replaces a webhook Trigger's token and shows it once;
 * - `GET /auth/triggers/:id/runs` lists its runs, newest first;
 * - `POST /auth/triggers/:id/runs/:runId/run` and `.../skip` answer a missed run's card.
 */
export function triggersHttp(
  profiles: Pick<
    ProfileAccess,
    "store" | "agentsOf" | "triggers" | "triggerClock" | "triggerEvents" | "triggerWebhooks"
  >,
) {
  const { store } = profiles;
  const manager = createTriggerManager(profiles);

  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    const profileId = identity.id;
    const method = req.method ?? "GET";

    if (path === "/auth/trigger-events") {
      if (method !== "GET") {
        reply(405, { error: "method_not_allowed" });
        return;
      }
      reply(200, profiles.triggerEvents?.directory.catalog(profileId) ?? { connectors: [] });
      return;
    }

    if (path === "/auth/triggers") {
      if (method === "GET") {
        reply(200, { triggers: manager.list(profileId) });
        return;
      }
      if (method === "POST") {
        const parsed = manager.parseCreate(profileId, await readJson(req));
        if (!parsed.ok) {
          reply(parsed.status, { error: parsed.error });
          return;
        }
        const created = await manager.create(profileId, parsed.value);
        if (created.ok) reply(201, created.value);
        else
          reply(created.status, {
            error: created.error,
            // The limit says in plain words what to do.
            ...(created.status === 409 && created.detail !== undefined
              ? { message: created.detail }
              : {}),
          });
        return;
      }
      reply(405, { error: "method_not_allowed" });
      return;
    }

    const match =
      /^\/auth\/triggers\/([^/]+)(\/run|\/runs|\/webhook-token|\/runs\/[^/]+\/(?:run|skip))?$/.exec(
        path,
      );
    const trigger = match?.[1] === undefined ? undefined : store.triggers.get(profileId, match[1]);
    if (match === null || trigger === undefined || trigger.deleted) {
      reply(404, { error: "not_found" });
      return;
    }
    const action = match[2];
    if (action === undefined && method === "DELETE") {
      manager.remove(profileId, trigger);
      reply(200, { id: trigger.id });
      return;
    }
    if (action === "/webhook-token" && method === "POST") {
      // A new token replaces the old one at once; it is shown this once, like the first.
      if (!trigger.webhook || profiles.triggerWebhooks === undefined) {
        reply(400, { error: "not_a_webhook_trigger" });
        return;
      }
      reply(200, {
        ...manager.shown(trigger),
        webhookToken: profiles.triggerWebhooks.issue(trigger.id),
      });
      return;
    }
    if (action === undefined && method === "PATCH") {
      const parsed = manager.parseUpdate(profileId, trigger, await readJson(req));
      if (!parsed.ok) {
        reply(parsed.status, { error: parsed.error });
        return;
      }
      const updated = manager.update(profileId, trigger, parsed.value);
      if (updated.ok) reply(200, updated.value);
      else reply(updated.status, { error: updated.error });
      return;
    }
    if (action === "/run" && method === "POST") {
      if (trigger.paused) {
        reply(409, { error: "paused" });
        return;
      }
      const run = await profiles.triggers?.runNow(trigger);
      if (run === undefined) {
        // Running too often paused it just now.
        const latest = store.triggers.get(profileId, trigger.id);
        reply(409, { error: latest?.paused === true ? "paused" : "preparing_update" });
        return;
      }
      reply(202, publicRun(store.triggers.run(run.id) as StoredTriggerRun));
      return;
    }
    // The missed card's answers: "Run now" runs the missed due time, "Skip" records it as skipped.
    const answer = /^\/runs\/([^/]+)\/(run|skip)$/.exec(action ?? "");
    if (answer?.[1] !== undefined && method === "POST") {
      const runId = decodeURIComponent(answer[1]);
      const missed = store.triggers.run(runId);
      if (missed?.triggerId !== trigger.id) {
        reply(404, { error: "not_found" });
        return;
      }
      if (answer[2] === "skip") {
        if (!profiles.triggers?.skipMissed(trigger, runId)) {
          reply(409, { error: "not_missed" });
          return;
        }
        reply(200, publicRun(store.triggers.run(runId) as StoredTriggerRun));
        return;
      }
      if (trigger.paused) {
        reply(409, { error: "paused" });
        return;
      }
      const started = await profiles.triggers?.runMissed(trigger, runId);
      if (started === "not_missed") {
        reply(409, { error: "not_missed" });
        return;
      }
      if (started === undefined) {
        reply(409, { error: "preparing_update" });
        return;
      }
      reply(202, publicRun(store.triggers.run(runId) as StoredTriggerRun));
      return;
    }
    if (action === "/runs" && method === "GET") {
      reply(200, { runs: store.triggers.runs(trigger.id).map(publicRun) });
      return;
    }
    reply(405, { error: "method_not_allowed" });
  };
}
