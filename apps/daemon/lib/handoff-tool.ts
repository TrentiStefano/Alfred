import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { HandoffSuggestion } from "@alfred/protocol";

/** The Main Agent's Tool for suggesting a Handoff to one of its Profile's Subagents. */
export const HANDOFF_TOOL_NAME = "suggest_handoff";

/** A Subagent the Main Agent may suggest a Handoff to. */
export interface HandoffTarget {
  id: string;
  name: string;
  description: string;
}

/**
 * The Handoff suggestion a `suggest_handoff` result carries in its details, or `undefined` when the
 * value is none: the Tool records one only when it accepted the suggestion.
 */
export function handoffOf(details: unknown): HandoffSuggestion | undefined {
  if (typeof details !== "object" || details === null || !("handoff" in details)) return undefined;
  const handoff = details.handoff;
  if (typeof handoff !== "object" || handoff === null) return undefined;
  if (!("agentId" in handoff) || !("brief" in handoff)) return undefined;
  const { agentId, brief } = handoff;
  return typeof agentId === "string" && typeof brief === "string" ? { agentId, brief } : undefined;
}

/**
 * The `suggest_handoff` Tool of a Main Agent whose Profile has `subagents`, every one of them
 * whatever it shares with the Main Agent. It sends nothing: the suggestion becomes a card in the
 * Main Agent Thread, and the Profile decides whether to send the brief to the Subagent.
 */
export function createHandoffTool(subagents: readonly HandoffTarget[]) {
  const listed = subagents
    .map((subagent) => `- ${subagent.id} (${subagent.name}): ${subagent.description}`)
    .join("\n");
  const suggestHandoff = {
    name: HANDOFF_TOOL_NAME,
    description: `Suggest that the Profile continues this topic directly with one of its Subagents. The Profile sees a card with your brief and decides whether to send it; nothing is sent to the Subagent now. Write the brief as the Profile's first message to the Subagent, with the context it needs. Name the Subagent by its id:\n${listed}\nRisk level: read.`,
    parameters: obj({
      agent: str({ minLength: 1, maxLength: 64 }),
      brief: str({ minLength: 1, maxLength: 4000 }),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: ({ agent, brief }) => {
      const subagent = subagents.find((candidate) => candidate.id === agent);
      if (subagent === undefined || brief.trim().length === 0) {
        return Promise.resolve({
          isError: true,
          output: [
            {
              type: "text" as const,
              text:
                subagent === undefined
                  ? `"${agent}" is not one of this Profile's Subagents. No Handoff was suggested.`
                  : "The brief is blank. No Handoff was suggested.",
            },
          ],
        });
      }
      return Promise.resolve({
        output: [
          {
            type: "text" as const,
            text: `Suggested continuing with ${subagent.name}. The Profile decides whether to send the brief.`,
          },
        ],
        details: { handoff: { agentId: subagent.id, brief: brief.trim() } },
      });
    },
  } satisfies ToolRegistration<Schema<{ agent: string; brief: string }>> & { risk: RiskLevel };
  return defineExtension({ name: "alfred_handoff", tools: [suggestHandoff] });
}
