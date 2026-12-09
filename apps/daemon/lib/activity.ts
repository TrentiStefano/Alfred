import type { LiveState } from "@earendil-works/pi-durable";
import type { AgentActivity } from "@alfred/protocol";
import { DELEGATE_TOOL_NAME } from "./delegation.ts";
import { HANDOFF_TOOL_NAME } from "./handoff-tool.ts";
import {
  DELETE_NOTE_TOOL,
  SAVE_NOTE_TOOL,
  SEARXNG_SEARCH_TOOL,
  SHOPPING_BATCH_TOOL,
} from "./tool-catalog.ts";

export const THINKING_LABEL = "Thinking…";
export const WORKING_LABEL = "Working…";
export const WAITING_FOR_APPROVAL_LABEL = "Waiting for your Approval…";

const TOOL_LABELS: ReadonlyMap<string, string> = new Map([
  [SEARXNG_SEARCH_TOOL.name, "Searching the web…"],
  ["shopping_list_find", "Checking the Shopping Lists…"],
  [SHOPPING_BATCH_TOOL.name, "Updating a Shopping List…"],
  ["shopping_list_propose_batch", "Drafting Shopping List items…"],
  ["shopping_list_suggest_pin", "Suggesting a Shopping List to pin…"],
  [SAVE_NOTE_TOOL.name, "Saving a note…"],
  [DELETE_NOTE_TOOL.name, "Deleting a note…"],
  [HANDOFF_TOOL_NAME, "Suggesting a Handoff…"],
]);

/** The status line's action label for a running Tool; a Tool without one gets a generic label. */
export function toolActivityLabel(tool: string): string {
  return TOOL_LABELS.get(tool) ?? WORKING_LABEL;
}

/** The status line's label while the Main Agent waits for a Subagent's answer. */
export function askingLabel(subagentName: string): string {
  return `Asking ${subagentName}…`;
}

function delegationOf(details: unknown): { agentId: string; threadId: string } | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const { agentId, threadId } = details as Record<string, unknown>;
  return typeof agentId === "string" && typeof threadId === "string"
    ? { agentId, threadId }
    : undefined;
}

/**
 * What `agentId` is doing in a conversation, from its live state: nothing while no run is busy,
 * the first unfinished Tool call of the round, or else thinking. A parked `delegate` call names
 * the Subagent asked and its delegated Thread; another parked call waits for an Approval.
 */
export function agentActivity(
  agentId: string,
  live: LiveState | undefined,
  subagentName: (id: string) => string | undefined,
): AgentActivity | undefined {
  if (live?.run === undefined) return undefined;
  const slot = live.tools?.find((candidate) => candidate.status !== "done");
  if (slot === undefined) return { agentId, label: THINKING_LABEL };
  if (slot.name === DELEGATE_TOOL_NAME) {
    const delegation = delegationOf(slot.details);
    if (delegation === undefined) return { agentId, label: WORKING_LABEL };
    return {
      agentId,
      label: askingLabel(subagentName(delegation.agentId) ?? delegation.agentId),
      delegation,
    };
  }
  if (slot.status === "sleeping" || slot.status === "waiting") {
    return { agentId, label: WAITING_FOR_APPROVAL_LABEL };
  }
  return { agentId, label: toolActivityLabel(slot.name) };
}
