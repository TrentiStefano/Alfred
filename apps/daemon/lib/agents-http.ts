import type { IncomingMessage } from "node:http";
import type { AgentAppearance, AgentList } from "@alfred/protocol";
import { bearerToken } from "./profile-http.ts";
import type { AgentListing, ProfileAccess } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

const SUBAGENT_AVATARS = ["pair-left", "pair-right"] as const;
const SUBAGENT_INKS = ["blue", "green", "plum", "rust", "ochre"] as const;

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

/** `GET /auth/agents`: the signed-in Profile's Agents, each as it looks to the Profile. */
export function agentsHttp(profiles: Pick<ProfileAccess, "store" | "agentsOf">) {
  return (req: IncomingMessage, reply: Reply): void => {
    const identity = profiles.store.identity(bearerToken(req));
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
          profiles.store.agentAppearance(identity.id, agent.id) ??
          defaultAppearance(agent, Math.max(index - 1, 0)),
      })),
    };
    reply(200, list);
  };
}
