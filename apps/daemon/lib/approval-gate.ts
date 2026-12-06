import { ToolTask, defineExtension, defineSignal, hook } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { Approval, ApprovalRisk } from "@alfred/protocol";
import { approvalDigest, callKeyOf, type ApprovalStore, type ParkedCall } from "./approvals.ts";

/**
 * Wakes a parked Tool call after its Approval was answered. It carries nothing: the gate reads the
 * answer from the Approval record, which was claimed atomically before the wake.
 */
export const ApprovalAnswered = defineSignal({
  name: "alfred.approval-answered",
  version: 1,
  schema: obj({}),
});

/** A Tool whose calls wait for an Approval before they run. */
export interface GatedTool {
  label: string;
  risk: ApprovalRisk;
}

export interface ApprovalGateOptions {
  store: ApprovalStore;
  profileId: string;
  threadId: string;
  agentName: string;
  tools: ReadonlyMap<string, GatedTool>;
  /** Called when a call's Approval is created, to show it in the Thread live. */
  onCreated(approval: Approval): void;
}

export function notApprovedText(note: string | undefined): string {
  const reason = note === undefined ? "" : ` Their note: ${note}`;
  return `The Profile did not approve this call, so it was not run.${reason}`;
}

/**
 * Parks every call to a gated Tool before it runs, until its Profile answers the Approval. Pi Durable
 * reruns the gate on every wake and after a restart; each rerun finds the same Approval, checks that
 * the call still matches what was shown, and obeys the recorded answer.
 */
export function createApprovalGate(options: ApprovalGateOptions) {
  return defineExtension({
    name: "alfred_approvals",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api) => {
          const tool = options.tools.get(call.name);
          if (tool === undefined) return undefined;
          const parked: ParkedCall = {
            callKey: callKeyOf(options.profileId, api.taskId, call.id),
            taskId: Number(api.taskId),
            profileId: options.profileId,
            agentName: options.agentName,
            threadId: options.threadId,
            tool: call.name,
            toolLabel: tool.label,
            risk: tool.risk,
            arguments: call.arguments as ParkedCall["arguments"],
          };
          const { approval, created } = options.store.park(parked);
          if (created) options.onCreated(approval);
          if (approval.digest !== approvalDigest(parked)) {
            return {
              block: "This call changed after it was shown for Approval, so it was not run.",
            };
          }
          switch (approval.status) {
            case "approved":
              return undefined;
            case "rejected":
              return { block: notApprovedText(approval.note) };
            case "expired":
              return { block: "The Approval for this call expired, so it was not run." };
            case "pending":
              return { sleep: { signals: [ApprovalAnswered.key(approval.id)] } };
          }
        },
      }),
    ],
  });
}
