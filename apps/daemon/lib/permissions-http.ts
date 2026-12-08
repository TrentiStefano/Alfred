import type { IncomingMessage } from "node:http";
import { RuleChangeRequestSchema } from "@alfred/protocol";
import { RuleChangeRefusal } from "./approval-rules.ts";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

const REFUSAL_STATUS = {
  invalid_rule_change: 400,
  rule_not_allowed: 403,
  rule_owner_only: 403,
  rule_below_baseline: 409,
  rule_destructive_standing: 409,
  rule_unknown_tool: 404,
} as const;

/**
 * The Permissions page's routes. Being signed in is enough authority; the rules decide what each
 * Profile may change.
 * - `GET /auth/permissions`: every Tool with the rules in force for the viewer, and whether to show
 *   its one-time Shopping List grant-again notice.
 * - `POST /auth/permissions/regrant-notice`: dismiss that notice for good.
 * - `POST /auth/permissions/rules`: change one rule; answers with that Tool's rules.
 * - `GET /auth/permissions/history`: the rule-change history: all of it for the Owner, and for a
 *   Profile the entries that affect its calls.
 * - `GET /auth/permissions/standing-calls`: calls Standing Approvals let through; the Owner reads
 *   all, a Profile its own.
 */
export function permissionsHttp(store: ProfileStore) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const bearer = bearerToken(req);
    const identity = store.identity(bearer);
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    if (path === "/auth/permissions" && req.method === "GET") {
      reply(200, {
        tools: store.approvals.toolRules(identity.id),
        regrantNotice: store.regrantNoticeShown(identity.id),
      });
      return;
    }
    if (path === "/auth/permissions/regrant-notice" && req.method === "POST") {
      store.dismissRegrantNotice(identity.id);
      reply(200, { regrantNotice: false });
      return;
    }
    if (path === "/auth/permissions/history" && req.method === "GET") {
      reply(200, { changes: store.approvals.history(identity) });
      return;
    }
    if (path === "/auth/permissions/standing-calls" && req.method === "GET") {
      reply(200, { calls: store.approvals.standingCalls(identity) });
      return;
    }
    if (path === "/auth/permissions/rules" && req.method === "POST") {
      const body = await readJson(req);
      // The session may have ended while the body arrived.
      const actor = store.identity(bearer);
      if (actor === undefined) {
        reply(401, { error: "unauthorized" });
        return;
      }
      const request = RuleChangeRequestSchema.safeParse(body);
      if (!request.success) {
        reply(400, { error: "invalid_rule_change" });
        return;
      }
      try {
        reply(200, { tool: store.approvals.change(actor, request.data) });
      } catch (error) {
        if (!(error instanceof RuleChangeRefusal)) throw error;
        reply(REFUSAL_STATUS[error.code], { error: error.code });
      }
      return;
    }
    reply(404, { error: "not_found" });
  };
}
