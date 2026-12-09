import type { IncomingMessage } from "node:http";
import {
  AgentAppearanceSchema,
  AgentIdSchema,
  type AgentAppearance,
  type AgentList,
} from "@alfred/protocol";
import { bearerToken, readJson } from "./profile-http.ts";
import type { AgentListing, ProfileAccess } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

const SUBAGENT_AVATARS = ["pair-left", "pair-right"] as const;
const SUBAGENT_INKS = ["blue", "green", "plum", "rust", "ochre"] as const;

/**
 * `/auth/agents/<id>/appearance`, or the Owner's `/auth/profiles/<username>/agents/<id>/appearance`:
 * the username, if any, and the Agent id.
 */
function appearanceRoute(path: string): { username?: string; agentId: string } | undefined {
  const match = /^\/auth\/(?:profiles\/([a-zA-Z0-9._-]{1,64})\/)?agents\/([^/]+)\/appearance$/.exec(
    path,
  );
  const agentId = AgentIdSchema.safeParse(match?.[2]);
  if (match === null || !agentId.success) return undefined;
  return { ...(match[1] !== undefined ? { username: match[1] } : {}), agentId: agentId.data };
}

/** Whether `path` is one of the routes {@link agentsHttp} serves. */
export function isAgentsPath(path: string): boolean {
  return path === "/auth/agents" || appearanceRoute(path) !== undefined;
}

/**
 * How an Agent looks before the Profile changes it. The Main Agent is solo and black; Subagents take
 * the other avatars and inks in turn, so each one differs from the Main Agent at a glance.
 */
export function defaultAppearance(agent: AgentListing, subagentIndex: number): AgentAppearance {
  if (agent.kind === "main") return { name: agent.name, avatarId: "solo", ink: "black" };
  return {
    name: agent.name,
    avatarId: SUBAGENT_AVATARS[subagentIndex % SUBAGENT_AVATARS.length] ?? "pair-left",
    ink: SUBAGENT_INKS[subagentIndex % SUBAGENT_INKS.length] ?? "blue",
  };
}

/**
 * `GET /auth/agents`: the signed-in Profile's Agents, each as it looks to the Profile.
 * `GET|POST …/agents/<id>/appearance`: the appearance a Profile saved for one of its own Agents.
 * Only the Owner reaches another Profile's Agents, through `/auth/profiles/<username>/…`.
 */
export function agentsHttp(profiles: Pick<ProfileAccess, "store" | "agentsOf">) {
  const { store } = profiles;
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const route = appearanceRoute(path);
    if (route !== undefined) {
      await appearance(req, route.username, route.agentId, reply);
      return;
    }
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    if (req.method !== "GET") {
      reply(404, { error: "not_found" });
      return;
    }
    const list: AgentList = {
      // A Subagent's default stays the same whatever the others saved: it follows its place in the list.
      agents: profiles.agentsOf(identity.id).map((agent, index) => ({
        id: agent.id,
        kind: agent.kind,
        description: agent.description,
        threadId: agent.threadId,
        ...(agent.delegatedThreadId === undefined
          ? {}
          : { delegatedThreadId: agent.delegatedThreadId }),
        appearance:
          store.agentAppearance(identity.id, agent.id) ??
          defaultAppearance(agent, Math.max(index - 1, 0)),
      })),
    };
    reply(200, list);
  };

  async function appearance(
    req: IncomingMessage,
    username: string | undefined,
    agentId: string,
    reply: Reply,
  ): Promise<void> {
    const method = req.method;
    if (method !== "GET" && method !== "POST") {
      reply(404, { error: "not_found" });
      return;
    }
    const body = method === "POST" ? await readJson(req) : undefined;
    const target = store.appearanceProfile(bearerToken(req), username);
    if (target === "unauthorized") {
      reply(401, { error: "unauthorized" });
      return;
    }
    const agents = target === "not_found" ? [] : profiles.agentsOf(target.id);
    if (target === "not_found" || !agents.some((agent) => agent.id === agentId)) {
      // Another Profile's Agents do not exist for this one.
      reply(404, { error: "not_found" });
      return;
    }
    if (method === "GET") {
      reply(200, store.agentAppearance(target.id, agentId));
      return;
    }
    const parsed = AgentAppearanceSchema.safeParse(body);
    if (!parsed.success) {
      reply(400, { error: "invalid_agent_appearance" });
      return;
    }
    // Agents without a saved appearance go by their definition's name.
    const defaultNames = agents
      .filter(
        (agent) => agent.id !== agentId && store.agentAppearance(target.id, agent.id) === null,
      )
      .map((agent) => agent.name);
    if (!store.saveAgentAppearance(target.id, agentId, parsed.data, defaultNames)) {
      reply(409, { error: "duplicate_agent_name" });
      return;
    }
    reply(200, parsed.data);
  }
}
