import { ToolTask, defineExtension, defineSignal, hook } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { AgentOrigin } from "./agent-config.ts";
import type { AttachmentStore } from "./attachments.ts";
import { attachmentsReferredTo } from "./approval-attachments.ts";
import { approvalDigest, callKeyOf, type ApprovalStore, type ShownCall } from "./approvals.ts";

/**
 * Wakes a parked Tool call after its Approval was answered or expired. It carries nothing: the gate
 * reads the outcome from the Approval record, which was changed atomically before the wake.
 */
export const ApprovalAnswered = defineSignal({
  name: "alfred.approval-answered",
  version: 1,
  schema: obj({}),
});

/** A Tool whose calls may wait for an Approval, with the Risk level its Connector declares. */
export interface GatedTool {
  label: string;
  risk: RiskLevel;
  /** Optional argument-aware Risk level resolver (ADR 0006). */
  riskFor?: (args: Record<string, unknown>) => RiskLevel;
}

export interface ApprovalGateOptions {
  store: ApprovalStore;
  profileId: string;
  /** The Agent whose Harness runs the gate; its calls' Approvals name it. */
  origin: AgentOrigin;
  /** The Thread a conversation of the Harness serves, such as a Subagent's delegated Thread. */
  threadOf?: (conversationId: string) => string | undefined;
  /** The Tools whose calls the gate routes, by name. */
  tools: Pick<ReadonlyMap<string, GatedTool>, "get">;
  /** Where the Attachments a call refers to are looked up, to show and pin them. */
  attachments?: AttachmentStore;
  /** Whether a call in `threadId` belongs to an unattended run (Trigger or Follow-up). */
  isUnattended?: (threadId: string, conversationId: string) => boolean;
  /**
   * Returns `true` when the active turn started from an interactive Surface button that visibly
   * declared a single `write` effect matching `tool` (`risk === "write"` only; never `destructive`).
   */
  surfaceConsent?: (check: {
    conversationId: string;
    callKey: string;
    tool: string;
    risk: RiskLevel;
  }) => Promise<boolean> | boolean;
  /**
   * Writes a call out for its Approval: the arguments to show, which are what the call will do
   * (not necessarily what the Agent passed), or a plain reason the call can't run, which blocks it
   * without asking. `undefined` shows the call's own arguments. Runs on every rerun of the gate.
   */
  present?: (
    tool: string,
    args: Record<string, unknown>,
  ) => { arguments: Arguments } | { block: string } | undefined;
}

export function notApprovedText(note: string | undefined): string {
  const reason = note === undefined ? "" : ` Their note: ${note}`;
  return `The Profile did not approve this call, so it was not run.${reason}`;
}

export const EXPIRED_TEXT =
  "Nobody answered the Approval for this call within 7 days, so it expired and the call was not run.";

export const CANCELLED_TEXT =
  "The work that asked for this call was stopped, so its Approval was cancelled and the call was not run.";

export const RULES_CHANGED_TEXT =
  "The Approval rules for this call changed after it was approved, so it was not run. Ask again if it is still needed.";

/**
 * Whether a Tool result is the gate refusing a call: rejected, expired, cancelled, or outdated by
 * the rules.
 * Pi Durable wraps a blocked call's reason in its own text, so the reason is looked for inside it.
 */
export function isApprovalRefusal(text: string): boolean {
  return [notApprovedText(undefined), EXPIRED_TEXT, CANCELLED_TEXT, RULES_CHANGED_TEXT].some(
    (reason) => text.includes(reason),
  );
}

type Arguments = ShownCall["arguments"];

/**
 * Asks for an Approval before a gated Tool call runs, when the rules in force at that moment require
 * one (ADR 0006), and parks the call until it is answered or expires. Pi Durable reruns the gate on
 * every wake and after a restart; each rerun finds the same Approval, checks that the call still
 * matches what was shown, and obeys the recorded outcome.
 */
export function createApprovalGate(options: ApprovalGateOptions) {
  return defineExtension({
    name: "alfred_approvals",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api) => {
          const tool = options.tools.get(call.name);
          if (tool === undefined) return undefined;
          const { agentId } = options.origin;
          const callKey = callKeyOf(options.profileId, api.taskId, call.id, agentId);
          const presented = options.present?.(call.name, call.arguments);
          if (presented !== undefined && "block" in presented) return { block: presented.block };
          const args = presented?.arguments ?? (call.arguments as Arguments);
          const threadId =
            options.threadOf?.(String(api.conversationId)) ?? options.origin.threadId;
          const unattended = options.isUnattended?.(threadId, String(api.conversationId)) ?? false;
          const origin: AgentOrigin = { ...options.origin, threadId };
          const pinned =
            options.attachments === undefined
              ? []
              : attachmentsReferredTo(options.attachments, options.profileId, args);
          const declaredRisk = tool.riskFor?.(args) ?? tool.risk;
          let approval = options.store.forCall(callKey);
          // The same call was cut off by a restart after it started, so its change may already
          // have happened: it never runs again on a remembered rule or a Surface tap, only on a
          // fresh decision.
          const uncertainCall = {
            profileId: options.profileId,
            agentId,
            tool: call.name,
            arguments: args,
          };
          const uncertain = approval === undefined && options.store.isUncertain(uncertainCall);
          if (approval === undefined) {
            const routed = options.store.route(
              options.profileId,
              call.name,
              declaredRisk,
              unattended,
              {
                agentId,
                arguments: args,
              },
            );
            const route =
              uncertain && !routed.ask
                ? {
                    ask: true as const,
                    risk: declaredRisk === "destructive" ? declaredRisk : ("write" as const),
                    deciderId: options.profileId,
                  }
                : routed;
            if (!route.ask) {
              if (route.standing !== undefined) {
                options.store.recordStandingCall({
                  callKey,
                  profileId: options.profileId,
                  tool: call.name,
                  ...origin,
                  grantChangeId: route.standing,
                });
              }
              return undefined;
            }
            if (
              !unattended &&
              !uncertain &&
              options.surfaceConsent !== undefined &&
              (await options.surfaceConsent({
                conversationId: String(api.conversationId),
                callKey,
                tool: call.name,
                risk: declaredRisk,
              }))
            ) {
              return undefined;
            }
            approval = options.store.park({
              callKey,
              taskId: Number(api.taskId),
              profileId: options.profileId,
              deciderId: route.deciderId,
              ...origin,
              tool: call.name,
              toolLabel: tool.label,
              risk: route.risk,
              arguments: args,
              attachments: pinned,
            });
          }
          const shown = {
            tool: call.name,
            toolLabel: tool.label,
            risk: approval.risk,
            arguments: args,
            attachments: pinned,
          };
          if (approval.digest !== approvalDigest(shown)) {
            return {
              block: "This call changed after it was shown for Approval, so it was not run.",
            };
          }
          approval = options.store.current(approval);
          // Only the Profile's own answer settles an Uncertain call; an expiry or a cancelled
          // run leaves it open.
          if (approval.status === "approved" || approval.status === "rejected") {
            options.store.resolveUncertain(uncertainCall);
          }
          switch (approval.status) {
            case "approved":
              // The rules are checked again as the call runs: a reclassification or a new Owner
              // rule since the answer means that answer no longer covers it.
              return options.store.outdatedBy(
                approval.id,
                options.store.route(options.profileId, call.name, declaredRisk, unattended, {
                  agentId,
                  arguments: args,
                }),
              )
                ? { block: RULES_CHANGED_TEXT }
                : undefined;
            case "rejected":
              return { block: notApprovedText(approval.note) };
            case "expired":
              return { block: EXPIRED_TEXT };
            case "cancelled":
              return { block: CANCELLED_TEXT };
            case "pending":
              return { sleep: { signals: [ApprovalAnswered.key(approval.id)] } };
          }
        },
        afterTool: (call, result, api) => {
          const tool = options.tools.get(call.name);
          if (tool === undefined) return result;
          const cutOff = (result.diagnostics ?? []).some(
            (diagnostic) => diagnostic.code === "interrupted",
          );
          if (!cutOff) return result;
          const presented = options.present?.(call.name, call.arguments);
          if (presented !== undefined && "block" in presented) return result;
          options.store.markUncertain({
            profileId: options.profileId,
            agentId: options.origin.agentId,
            threadId: options.threadOf?.(String(api.conversationId)) ?? options.origin.threadId,
            tool: call.name,
            toolLabel: tool.label,
            arguments: presented?.arguments ?? call.arguments,
          });
          return result;
        },
      }),
    ],
  });
}
