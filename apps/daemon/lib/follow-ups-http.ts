import type { IncomingMessage } from "node:http";
import { bearerToken } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import { publicFollowUp } from "./follow-ups.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link followUpsHttp} serves. */
export function isFollowUpsPath(path: string): boolean {
  return path === "/auth/follow-ups" || path.startsWith("/auth/follow-ups/");
}

/**
 * Each Profile's pending Follow-ups:
 * - `GET /auth/follow-ups` (optional `?threadId=...`) lists pending Follow-ups;
 * - `DELETE /auth/follow-ups/:id` cancels a pending Follow-up so it never runs.
 */
export function followUpsHttp(profiles: Pick<ProfileAccess, "store">) {
  const { store } = profiles;

  return (req: IncomingMessage, path: string, reply: Reply, query?: URLSearchParams): void => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }

    if (path === "/auth/follow-ups" && req.method === "GET") {
      const threadId = query?.get("threadId") ?? undefined;
      const followUps = store.followUps.pending(identity.id, threadId).map(publicFollowUp);
      reply(200, { followUps });
      return;
    }

    const prefix = "/auth/follow-ups/";
    if (path.startsWith(prefix) && req.method === "DELETE") {
      const id = decodeURIComponent(path.slice(prefix.length));
      if (id.length === 0 || id.includes("/")) {
        reply(404, { error: "not_found" });
        return;
      }
      const cancelled = store.followUps.cancel(identity.id, id);
      if (cancelled === undefined) {
        reply(404, { error: "not_found" });
        return;
      }
      reply(200, { id: cancelled.id });
      return;
    }

    reply(404, { error: "not_found" });
  };
}
