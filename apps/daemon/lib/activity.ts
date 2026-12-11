import type { LiveState } from "@earendil-works/pi-durable";
import type { AgentActivity } from "@alfred/protocol";
import {
  ATTACHMENT_CREATE_TOOL_NAME,
  ATTACHMENT_READ_TOOL_NAME,
  ATTACHMENTS_LIST_TOOL_NAME,
} from "./attachment-tools.ts";
import { DELEGATE_TOOL_NAME, delegateCallDetails } from "./delegation.ts";
import { HANDOFF_TOOL_NAME } from "./handoff-tool.ts";
import { NOTIFY_TOOL_NAME } from "./notify-tool.ts";
import { createToolCatalog, type ToolCatalog } from "./tool-catalog.ts";

const BUILT_IN_CATALOG = createToolCatalog();

export const THINKING_LABEL = "Thinking…";
export const WORKING_LABEL = "Working…";
export const WAITING_FOR_APPROVAL_LABEL = "Waiting for your Approval…";

const NON_CATALOG_LABELS: ReadonlyMap<string, string> = new Map([
  [HANDOFF_TOOL_NAME, "Suggesting a Handoff…"],
  [NOTIFY_TOOL_NAME, "Notifying you…"],
  [ATTACHMENTS_LIST_TOOL_NAME, "Checking the attachments…"],
  [ATTACHMENT_READ_TOOL_NAME, "Reading an attachment…"],
  [ATTACHMENT_CREATE_TOOL_NAME, "Creating an attachment…"],
]);

/** The status line's action label for a running Tool; a Tool without one gets a generic label. */
export function toolActivityLabel(tool: string, catalog: ToolCatalog = BUILT_IN_CATALOG): string {
  return catalog.get(tool)?.activityLabel ?? NON_CATALOG_LABELS.get(tool) ?? WORKING_LABEL;
}

/** The status line's label while the Main Agent waits for a Subagent's answer. */
export function askingLabel(subagentName: string): string {
  return `Asking ${subagentName}…`;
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
  catalog?: ToolCatalog,
): AgentActivity | undefined {
  if (live?.run === undefined) return undefined;
  const slot = live.tools?.find((candidate) => candidate.status !== "done");
  if (slot === undefined) return { agentId, label: THINKING_LABEL };
  if (slot.name === DELEGATE_TOOL_NAME) {
    const delegation = delegateCallDetails(slot.details);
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
  return { agentId, label: toolActivityLabel(slot.name, catalog) };
}
