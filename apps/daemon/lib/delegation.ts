import {
  defineExtension,
  defineSignal,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, obj, oneOf, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import {
  formatSubagentList,
  type ShareWithMainAgent,
  type SubagentSummary,
} from "./agent-config.ts";

/** The id of a Subagent's read-only Thread for the questions one Main Agent Thread delegated to it. */
export function delegatedThreadId(agentId: string, fromThreadId: string): string {
  return `delegated:${agentId}:${fromThreadId}`;
}

/** The Main Agent Thread that `agentId`'s Thread `threadId` answers, when it is a delegated Thread. */
export function delegatedFromOf(agentId: string, threadId: string): string | undefined {
  const prefix = delegatedThreadId(agentId, "");
  return threadId.startsWith(prefix) && threadId.length > prefix.length
    ? threadId.slice(prefix.length)
    : undefined;
}

/** A Subagent the Main Agent may delegate to: one whose `shareWithMainAgent` is not `never`. */
export interface DelegateTarget extends SubagentSummary {
  share: Exclude<ShareWithMainAgent, "never">;
}

/** One delegated question, as the Main Agent's `delegate` call asks it. */
export interface DelegateRequest {
  agentId: string;
  /**
   * The question. Absent when rejoining a question asked before a restart, which its request id
   * finds; the call parked only once the question was admitted.
   */
  question?: string;
  /** Deterministic per call (`delegate:<taskId>:<callId>`): a rerun finds the same submission. */
  requestId: string;
  /** The Main Agent Thread asking; its delegated Thread with the Subagent is linked to it. */
  fromThreadId: string;
  /** Attachment ids the Subagent receives with the question; the caller already checked them. */
  attachments?: string[];
  /** The parked `delegate` call's task, which `DelegationSettled` wakes. */
  taskId: number;
}

/**
 * How a Main Agent reaches its Profile's Subagents. The daemon builds it per Profile, so a Main Agent
 * only ever sees and asks its own Profile's Subagents.
 */
export interface Delegation {
  subagents: readonly DelegateTarget[];
  /** How the Profile currently names `agentId`, falling back to its definition name. */
  subagentName?(agentId: string): string | undefined;
  /**
   * Hand the question to the Subagent's delegated Thread. Resolves once it is admitted; the answer
   * arrives later as `DelegationSettled` on `request.taskId`. Rejects when the Subagent is unreachable.
   */
  ask(request: DelegateRequest): Promise<void>;
  /**
   * Stop the question `requestId` asked, queued or being answered, and cancel the Approvals its
   * answer was waiting for. Asking again afterwards finds it settled.
   */
  cancel(request: Pick<DelegateRequest, "agentId" | "requestId" | "fromThreadId">): Promise<void>;
}

/** The request id of a `delegate` call: the same on every rerun of the call. */
export function delegateRequestId(taskId: unknown, callId: string): string {
  return `delegate:${String(taskId)}:${callId}`;
}

/** What a parked `delegate` call publishes for UIs, and how a restart finds it again. */
export interface DelegateCallDetails {
  agentId: string;
  threadId: string;
}

/** The Subagent and delegated Thread a parked `delegate` call recorded in its details, when valid. */
export function delegateCallDetails(details: unknown): DelegateCallDetails | undefined {
  if (typeof details !== "object" || details === null) return undefined;
  const { agentId, threadId } = details as Partial<Record<keyof DelegateCallDetails, unknown>>;
  return typeof agentId === "string" && typeof threadId === "string"
    ? { agentId, threadId }
    : undefined;
}

/** One Tool result in a Subagent's answer. */
export interface DelegatedToolResult {
  tool: string;
  text: string;
  isError: boolean;
  /** The call did not run because its Approval was rejected, expired or outdated by the rules. */
  refused: boolean;
}

/** What a Subagent's delegated Thread produced for one question. */
export type DelegatedAnswer =
  | {
      status: "answered";
      answer: string;
      toolResults: DelegatedToolResult[];
    }
  | { status: "failed"; reason: string };

/** The `delegate` call's result, as the Main Agent's model gets it. */
export interface DelegationOutcome {
  text: string;
  isError: boolean;
}

/** Wakes a parked `delegate` call with its Subagent's answer, or the failure to give one. */
export const DelegationSettled = defineSignal({
  name: "alfred.delegation-settled",
  version: 1,
  schema: obj({ text: str(), isError: bool() }),
});

const ANSWER_KEY = "answer";

export const DELEGATE_TOOL_NAME = "delegate";

/** What the Main Agent learns: the final answer, plus the Subagent's Tool results under `full`. */
export function delegationOutcome(
  target: DelegateTarget,
  answer: DelegatedAnswer,
): DelegationOutcome {
  if (answer.status === "failed") {
    return { text: `${target.name} could not answer: ${answer.reason}`, isError: true };
  }
  const list = (results: readonly DelegatedToolResult[]) =>
    results
      .map((result) => `- ${result.tool}${result.isError ? " (error)" : ""}: ${result.text}`)
      .join("\n");
  if (target.share === "full" && answer.toolResults.length > 0) {
    return {
      text: `${answer.answer}\n\nTool results:\n${list(answer.toolResults)}`,
      isError: false,
    };
  }
  // Even a summary names the calls that did not run for want of an Approval, so the Main Agent can
  // tell the Profile, whatever the Subagent's answer says.
  const refused = answer.toolResults.filter((result) => result.refused);
  if (refused.length === 0) return { text: answer.answer, isError: false };
  return {
    text: `${answer.answer}\n\nNot run, as the Approval was not given:\n${list(refused)}`,
    isError: false,
  };
}

function describe(subagents: readonly DelegateTarget[]): string {
  return [
    "Ask one of the Profile's Subagents a question and wait for its answer, then use it in your reply.",
    "Each Subagent keeps the context of the earlier questions from this Thread, so a follow-up may refer to them.",
    `Subagents:\n${formatSubagentList(subagents)}`,
  ].join("\n");
}

function text(value: string, isError = false): ToolExecutionResult {
  return { output: [{ type: "text", text: value }], ...(isError ? { isError } : {}) };
}

/**
 * The Main Agent's `delegate` Tool. A call hands the question to the Subagent's delegated Thread and
 * parks until the daemon signals `DelegationSettled`; once woken it returns that outcome. A rerun
 * after a crash asks again with the same request id, which finds the same submission. A restart
 * while it is parked runs no Tool code: the daemon rejoins the question from its details.
 */
export function createDelegateTool(
  delegation: Delegation,
  fromThreadId: string,
  /** Whether the Main Agent may read the Attachment `id`; with none given, no Attachment may be delegated. */
  canReadAttachment?: (id: string) => boolean,
) {
  const ids = delegation.subagents.map((agent) => agent.id) as [string, ...string[]];
  const delegate = {
    name: DELEGATE_TOOL_NAME,
    description: describe(delegation.subagents),
    parameters: obj({
      agent: oneOf(ids, { description: "The Subagent's id." }),
      question: str({
        minLength: 1,
        maxLength: 8000,
        description: "The question, self-contained.",
      }),
      attachments: opt(
        arr(str({ minLength: 1, maxLength: 80 }), {
          maxItems: 10,
          description:
            "Ids of Attachments the Subagent needs: it receives them with the question and may read them afterwards.",
        }),
      ),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: async (
      { agent, question, attachments },
      api,
      context,
    ): Promise<ToolExecutionResult | ToolPark> => {
      const settled = await api.readSignal(DelegationSettled, ANSWER_KEY, context);
      if (settled?.kind === "value") return text(settled.value.text, settled.value.isError);
      const target = delegation.subagents.find((candidate) => candidate.id === agent);
      if (target === undefined) return text(`There is no Subagent "${agent}".`, true);
      const unreadable = attachments?.find((id) => canReadAttachment?.(id) !== true);
      if (unreadable !== undefined) {
        return text(`The attachment ${unreadable} isn't available. Nothing was delegated.`, true);
      }
      const details: DelegateCallDetails = {
        agentId: target.id,
        threadId: delegatedThreadId(target.id, fromThreadId),
      };
      await api.details({ ...details }, context);
      try {
        await delegation.ask({
          agentId: target.id,
          question,
          requestId: delegateRequestId(api.taskId, api.callId),
          fromThreadId,
          ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
          taskId: Number(api.taskId),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return text(`${target.name} could not answer: ${reason}`, true);
      }
      return { kind: "sleep", signals: [DelegationSettled.key(ANSWER_KEY)] };
    },
    // Stopping the Main Agent's turn aborts the parked call: the Subagent stops answering too.
    cancel: async ({ agent }, api) => {
      await delegation.cancel({
        agentId: agent,
        requestId: delegateRequestId(api.taskId, api.callId),
        fromThreadId,
      });
    },
  } satisfies ToolRegistration<
    Schema<{ agent: string; question: string; attachments?: string[] }>
  > & {
    risk: RiskLevel;
  };
  return defineExtension({ name: "alfred_delegation", tools: [delegate] });
}
