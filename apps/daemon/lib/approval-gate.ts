import {
  ToolTask,
  defineExtension,
  defineSignal,
  hook,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { Approval, ApprovalRisk } from "@alfred/protocol";
import type { ApprovalStore, ParkedCall } from "./approvals.ts";

/** Delivered to a parked Tool call's task when its Profile answers the Approval. */
export const ApprovalAnswered = defineSignal({
  name: "alfred.approval-answer",
  version: 1,
  schema: obj({ decision: str(), note: opt(str()) }),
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
  /** Called when an Approval is created or answered, to update the Thread live. */
  onChange(approval: Approval): void;
}

export function notApprovedText(note: string | undefined): string {
  const reason = note === undefined ? "" : ` Their note: ${note}`;
  return `The Profile did not approve this call, so it was not run.${reason}`;
}

/**
 * Parks every call to a gated Tool before it runs, until its Profile answers the Approval. Pi Durable
 * reruns the gate on every wake and after a restart, so it re-reads the same Approval and its answer.
 */
export function createApprovalGate(options: ApprovalGateOptions) {
  return defineExtension({
    name: "alfred_approvals",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const tool = options.tools.get(call.name);
          if (tool === undefined) return undefined;
          const parked: ParkedCall = {
            callKey: `${String(api.taskId)}:${call.id}`,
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
          if (created) options.onChange(approval);

          const answer = await api.readSignal(ApprovalAnswered, approval.id, context);
          if (answer?.kind !== "value") {
            return { sleep: { signals: [ApprovalAnswered.key(approval.id)] } };
          }
          const decision = answer.value.decision === "approve" ? "approve" : "reject";
          const resolved = options.store.resolve(approval.id, decision, answer.value.note);
          if (resolved !== undefined) options.onChange(resolved);
          return decision === "approve" ? undefined : { block: notApprovedText(answer.value.note) };
        },
      }),
    ],
  });
}

/** The fake `write` Tool on the Main Agent, which exercises the Approval loop on fake data. */
export const SAVE_NOTE_TOOL = {
  name: "alfred_save_note",
  label: "Save a note",
  risk: "write",
} as const;

export function createSaveNoteTool(store: ApprovalStore, profileId: string) {
  const saveNote = {
    name: SAVE_NOTE_TOOL.name,
    description:
      "Save a short note for the Profile. This demo Tool touches no System of record and always waits for the Profile's Approval. Risk level: write.",
    parameters: obj({ text: str({ minLength: 1, maxLength: 500 }) }),
    risk: SAVE_NOTE_TOOL.risk,
    replay: "safe" as const,
    execute: ({ text }, api) => {
      store.saveDemoNote(profileId, `${String(api.taskId)}:${api.callId}`, text);
      return Promise.resolve({
        output: [{ type: "text" as const, text: `Saved the note: ${text}` }],
      });
    },
  } satisfies ToolRegistration<Schema<{ text: string }>> & { risk: RiskLevel };
  return defineExtension({ name: "alfred_demo_notes", tools: [saveNote] });
}
