import type { IncomingMessage } from "node:http";
import {
  AcceptSuggestionsRequestSchema,
  RuleChangeRequestSchema,
  type ToolRules,
} from "@alfred/protocol";
import { RuleChangeRefusal, type StoredToolRules } from "./approval-rules.ts";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

/**
 * The Permissions page's routes. Being signed in is enough authority; the rules decide what each
 * Profile may change.
 * - `GET /auth/permissions`: every Tool with the rules in force for the viewer and the viewer's
 *   Agents that have it, and whether to show its one-time Shopping List grant-again notice.
 * - `POST /auth/permissions/regrant-notice`: dismiss that notice for good.
 * - `POST /auth/permissions/rules`: change one rule; answers with that Tool's rules.
 * - `POST /auth/permissions/accept-suggestions`: the Owner sets each unclassified Tool of a Connector
 *   to its suggested Risk level; answers with the Tools it changed.
 * - `GET /auth/permissions/history`: the rule-change history: all of it for the Owner, and for a
 *   Profile the entries that affect its calls.
 * - `GET /auth/permissions/standing-calls`: calls Standing Approvals let through; the Owner reads
 *   all, a Profile its own.
 */
export function permissionsHttp(profiles: Pick<ProfileAccess, "store" | "agentsOf">) {
  const { store } = profiles;

  /** `rules` with the viewer's Agents that have the Tool, by the names the viewer gave them. */
  function withAgents(viewerId: string, rules: StoredToolRules): ToolRules {
    const agents = profiles
      .agentsOf(viewerId)
      .filter((agent) => agent.tools.includes(rules.tool))
      .map((agent) => ({
        id: agent.id,
        name: store.agentAppearance(viewerId, agent.id)?.name ?? agent.name,
      }));
    return { ...rules, agents };
  }

  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const bearer = bearerToken(req);
    const identity = store.identity(bearer);
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    if (path === "/auth/permissions" && req.method === "GET") {
      reply(200, {
        tools: store.approvals
          .toolRules(identity.id)
          .map((rules) => withAgents(identity.id, rules)),
        regrantNotice: store.regrantNoticePending(identity.id),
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
      try {
        const request = RuleChangeRequestSchema.safeParse(body);
        if (!request.success) throw new RuleChangeRefusal("invalid_rule_change");
        reply(200, { tool: withAgents(actor.id, store.approvals.change(actor, request.data)) });
      } catch (error) {
        if (!(error instanceof RuleChangeRefusal)) throw error;
        reply(error.status, { error: error.code });
      }
      return;
    }
    if (path === "/auth/permissions/accept-suggestions" && req.method === "POST") {
      const body = await readJson(req);
      const actor = store.identity(bearer);
      if (actor === undefined) {
        reply(401, { error: "unauthorized" });
        return;
      }
      try {
        const request = AcceptSuggestionsRequestSchema.safeParse(body);
        if (!request.success) throw new RuleChangeRefusal("invalid_rule_change");
        const tools = store.approvals.acceptSuggestedLevels(actor, request.data.connector);
        reply(200, { tools: tools.map((rules) => withAgents(actor.id, rules)) });
      } catch (error) {
        if (!(error instanceof RuleChangeRefusal)) throw error;
        reply(error.status, { error: error.code });
      }
      return;
    }
    reply(404, { error: "not_found" });
  };
}
