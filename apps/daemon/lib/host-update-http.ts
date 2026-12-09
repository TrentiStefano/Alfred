import type { IncomingMessage } from "node:http";
import { ProfileSessionTokenSchema } from "@alfred/protocol";
import type { ProfileStore } from "./profiles.ts";
import { readJson } from "./profile-http.ts";
import type { createHostReleaseChecker } from "./host-release-checker.ts";

type Reply = (status: number, payload: unknown) => void;

/** Owner-only local settings and dismissal boundary for host update notices. */
export function hostUpdateHttp(
  store: ProfileStore,
  checker: ReturnType<typeof createHostReleaseChecker>,
) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const parsed = ProfileSessionTokenSchema.safeParse(req.headers.authorization?.slice(7));
    const token =
      req.headers.authorization?.startsWith("Bearer ") && parsed.success ? parsed.data : "";
    const identity = store.identity(token);
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    if (!identity.owner) {
      reply(403, { error: "owner_required" });
      return;
    }

    if (path === "/auth/host-updates" && req.method === "GET") {
      reply(200, checker.settings());
      return;
    }
    if (path === "/auth/host-updates" && req.method === "PUT") {
      const body = await readJson(req);
      if (
        typeof body !== "object" ||
        body === null ||
        typeof (body as { enabled?: unknown }).enabled !== "boolean"
      ) {
        reply(400, { error: "invalid_request" });
        return;
      }
      store.setHostUpdateChecks((body as { enabled: boolean }).enabled);
      if ((body as { enabled: boolean }).enabled) void checker.check();
      reply(200, checker.settings());
      return;
    }
    if (path === "/auth/host-updates/check" && req.method === "POST") {
      await checker.check();
      reply(200, checker.settings());
      return;
    }
    if (path === "/auth/host-updates/dismiss" && req.method === "POST") {
      const body = await readJson(req);
      const version =
        typeof body === "object" &&
        body !== null &&
        typeof (body as { version?: unknown }).version === "string"
          ? (body as { version: string }).version
          : "";
      if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
        reply(400, { error: "invalid_request" });
        return;
      }
      store.dismissHostUpdate(version);
      reply(200, checker.settings());
      return;
    }
    reply(404, { error: "not_found" });
  };
}
