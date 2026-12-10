import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import { formatSubagentList, type SubagentSummary } from "./agent-config.ts";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { HandoffSuggestion } from "@alfred/protocol";

/** The Main Agent's Tool for suggesting a Handoff to one of its Profile's Subagents. */
export const HANDOFF_TOOL_NAME = "suggest_handoff";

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
export function createHandoffTool(
  subagents: readonly SubagentSummary[],
  /** How the Tool checks and grants Attachments; with none given, it hands none over. */
  attachments?: {
    canRead(id: string): boolean;
    grant(subagentId: string, ids: readonly string[]): void;
  },
) {
  const listed = formatSubagentList(subagents);
  const suggestHandoff = {
    name: HANDOFF_TOOL_NAME,
    description: `Suggest that the Profile continues this topic directly with one of its Subagents. The Profile sees a card with your brief and decides whether to send it; nothing is sent to the Subagent now. Write the brief as the Profile's first message to the Subagent, with the context it needs. Name the Subagent by its id:\n${listed}\nName the ids of any Attachments the Subagent needs in "attachments": it may read them from then on. Risk level: read.`,
    parameters: obj({
      agent: str({ minLength: 1, maxLength: 64 }),
      brief: str({ minLength: 1, maxLength: 4000 }),
      attachments: opt(arr(str({ minLength: 1, maxLength: 80 }), { maxItems: 10 })),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: ({ agent, brief, attachments: ids }) => {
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
      const unreadable = ids?.find((id) => attachments?.canRead(id) !== true);
      if (unreadable !== undefined) {
        return Promise.resolve({
          isError: true,
          output: [
            {
              type: "text" as const,
              text: `The attachment ${unreadable} isn't available. No Handoff was suggested.`,
            },
          ],
        });
      }
      // The Subagent may read these once the Profile continues with it; the grant is idempotent.
      if (ids !== undefined && ids.length > 0) attachments?.grant(subagent.id, ids);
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
  } satisfies ToolRegistration<Schema<{ agent: string; brief: string; attachments?: string[] }>> & {
    risk: RiskLevel;
  };
  return defineExtension({ name: "alfred_handoff", tools: [suggestHandoff] });
}
