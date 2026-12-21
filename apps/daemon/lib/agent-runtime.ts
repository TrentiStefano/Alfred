import {
  DEFAULT_MAIN_AGENT_NAME,
  DEFAULT_MAIN_THREAD_ID,
  type ApprovalDecisionMessage,
  type DeltaEvent,
  type Interruption,
  type ProtocolErrorCode,
  type RuleChangeChannel,
  type SurfaceActionMessage,
  type ThreadMessage,
  type ThreadSnapshot,
  type TriggerResultCard,
  type TriggerNoteCard,
  type TriggerRunCard,
} from "@alfred/protocol";
import type { DelegatedAnswer, DelegationOutcome } from "./delegation.ts";
import type { MessageAttachments } from "./attachments.ts";

export interface SubmitInput {
  threadId: string;
  requestId: string;
  text: string;
  /** Attachments sent with the message, already read from the Profile's store. */
  attachments?: MessageAttachments;
  /** Said aloud in Voice mode: the Agent is asked for a spoken summary of its answer. */
  spoken?: boolean;
  /** A note only the Agent gets, such as the Surface items a spoken reference resolved to. */
  contextNote?: string;
}

export interface SurfaceActionInput {
  threadId: string;
  requestId: string;
  surfaceId: string;
  actionName: string;
  dataModel: SurfaceActionMessage["dataModel"];
}

export interface SubmitResult {
  threadId: string;
  requestId: string;
  submissionId: string;
  deduplicated: boolean;
}

export interface ThreadDeltaEvent {
  threadId: string;
  seq: number;
  event: DeltaEvent;
}

export interface ThreadSubscription {
  snapshot: ThreadSnapshot;
  seq: number;
  unsubscribe(): void;
}

/** A question a Main Agent Thread delegated to a Subagent, for its delegated Thread. */
export interface DelegatedQuestion {
  threadId: string;
  requestId: string;
  /** Absent to rejoin a question already admitted with `requestId`, such as after a restart. */
  question?: string;
  /** Attachments that go with the question into the Subagent's first message and Thread. */
  attachments?: MessageAttachments;
}

/** A run of a Trigger, for the Agent to work on in the Trigger's Thread with nobody present. */
export interface TriggerRunInput {
  threadId: string;
  /** The run id: admitting it again finds the same run, such as after a restart. */
  requestId: string;
  /** Absent to rejoin a run already admitted with `requestId`. */
  run?: { card: TriggerRunCard; instructions: string };
}

/** How a Trigger run ended. */
export type TriggerRunOutcome = { ok: true; reply: string } | { ok: false; reason: string };

/** A one-time Follow-up continuation in an existing Thread, run with nobody present. */
export interface FollowUpRunInput {
  threadId: string;
  /** `followup:<id>`: admitting it again finds the same run, such as after a restart. */
  requestId: string;
  /** Absent to rejoin a Follow-up already admitted with `requestId`. */
  note?: string;
}

/** A Profile's answer to one of its pending Approvals, as it was shown (`digest`). */
export type ApprovalAnswer = Omit<ApprovalDecisionMessage, "type"> & {
  channel?: RuleChangeChannel;
};

/** Where the Profile stopped listening to a spoken reply, for the Thread to keep. */
export interface RecordInterruptionInput {
  threadId: string;
  interruption: Interruption;
  /** The caption of the last sentence that finished playing, for the note the Agent gets. */
  sentence?: string;
}

/** One durable voice exchange (spoken turn + completed or partial interrupted reply). */
export interface RecordSpokenExchangeInput {
  threadId: string;
  /** Stable idempotent request id so retries/reconnects never duplicate turns. */
  requestId: string;
  /** Spoken Profile utterance text, when not already admitted via normal submit. */
  ownerText?: string;
  /** Agent/spontaneous reply text (complete answer, or heard prefix if interrupted incomplete). */
  agentText?: string;
  /** True when storing only a partial spontaneous reply after mid-speech interruption. */
  partial?: boolean;
  /** True when playback reports were late or missing so exact heard offset is uncertain. */
  uncertain?: boolean;
  /** Confirmed last heard position inside the reply when interrupted. */
  interruption?: {
    afterSentence: number;
    offset: number;
    sentence?: string;
  };
}

export interface RecordSpokenExchangeResult {
  requestId: string;
  deduplicated: boolean;
}

/** What cancelling one request did. */
export type RequestCancellation = "withdrawn" | "stopped" | "settled" | "not_found";

export interface AgentRuntime {
  getSnapshot(threadId?: string): Promise<ThreadSnapshot>;
  subscribeThread(
    threadId: string,
    listener: (delta: ThreadDeltaEvent) => void,
  ): Promise<ThreadSubscription>;
  submit(input: SubmitInput): Promise<SubmitResult>;
  /** Dispatch a `read` interactive action from an A2UI Surface in the same Thread. */
  submitSurfaceAction?(input: SurfaceActionInput): Promise<SubmitResult>;
  /**
   * Keep an Interrupted marker in the Thread, once per reply: every device sees it, and the
   * Profile's next turn carries a note telling the Agent where they stopped listening.
   */
  recordInterruption?(input: RecordInterruptionInput): Promise<{ deduplicated: boolean }>;
  /** Persist a completed or partial interrupted voice exchange idempotently in the same Thread. */
  recordSpokenExchange?(input: RecordSpokenExchangeInput): Promise<RecordSpokenExchangeResult>;
  /**
   * How the Agent asked for its answer to the spoken request `requestId` to be spoken, as its last
   * successful `voice_summary` call recorded it: unvalidated, or undefined when it made none.
   */
  spokenRendition?(threadId: string, requestId: string): Promise<unknown>;
  /** Resolves after the Thread has no active or queued Agent work. */
  waitForIdle?(): Promise<void>;
  /** Wake a parked Tool call after its Approval was answered or expired; the gate reads the outcome. */
  wakeApproval?(taskId: number, approvalId: string): Promise<void>;
  /**
   * A Subagent: admit a delegated question into its delegated Thread, once per `requestId`. Resolves
   * once admitted; `settled` resolves with what the Thread produced for it.
   */
  delegate?(question: DelegatedQuestion): Promise<{ settled: Promise<DelegatedAnswer> }>;
  /**
   * A Subagent: stop the delegated question `requestId`, queued or being answered, and cancel the
   * Approvals its delegated Thread was waiting for.
   */
  cancelDelegation?(question: Omit<DelegatedQuestion, "question">): Promise<void>;
  /**
   * Stop the Agent's current turn in a Thread the Profile talks in: queued messages are withdrawn,
   * parked calls are cancelled with their Approvals. Resolves once the Thread is idle.
   */
  stop?(threadId: string): Promise<void>;
  /**
   * Cancel one request in a Thread the Profile talks in: `withdrawn` while it was still queued,
   * `stopped` when its run was the Agent's current one (its parked calls and their Approvals are
   * cancelled), `settled` when the Agent already finished it, `not_found` when it was never admitted.
   */
  cancelRequest?(threadId: string, requestId: string): Promise<RequestCancellation>;
  /**
   * Admit a Trigger run into the Trigger's Thread, once per `requestId`. Resolves once admitted;
   * `settled` resolves with how the run ended.
   */
  runTrigger?(input: TriggerRunInput): Promise<{ settled: Promise<TriggerRunOutcome> }>;
  /** A Main Agent: post a finished Trigger run's card in its Main Thread. */
  postTriggerCard?(input: { requestId: string; card: TriggerResultCard }): Promise<void>;
  /** Post a missed or skipped due time card in a Trigger Thread, once per `requestId`. */
  postTriggerNote?(input: {
    threadId: string;
    requestId: string;
    card: TriggerNoteCard;
  }): Promise<void>;
  /**
   * Admit a Follow-up continuation into an existing Thread, once per `requestId`, as an
   * unattended run.
   */
  runFollowUp?(input: FollowUpRunInput): Promise<{ settled: Promise<TriggerRunOutcome> }>;
  /** A Main Agent: wake its parked `delegate` call (`taskId`) with the outcome. */
  settleDelegation?(taskId: number, outcome: DelegationOutcome): Promise<void>;
  close?(): Promise<void>;
}

/** Structured runtime error mapped directly onto protocol `error` frames. */
export class AgentRuntimeError extends Error {
  readonly code: ProtocolErrorCode;
  readonly threadId: string | undefined;
  readonly requestId: string | undefined;

  constructor(
    code: ProtocolErrorCode,
    message: string,
    options: { threadId?: string; requestId?: string } = {},
  ) {
    super(message);
    this.name = "AgentRuntimeError";
    this.code = code;
    this.threadId = options.threadId;
    this.requestId = options.requestId;
  }
}

export interface StubAgentRuntimeOptions {
  threadId?: string;
  agentName?: string;
  replyText?: (prompt: string) => string;
  now?: () => Date;
}

function cloneSnapshot(snapshot: ThreadSnapshot): ThreadSnapshot {
  return {
    id: snapshot.id,
    agentName: snapshot.agentName,
    status: snapshot.status,
    messages: snapshot.messages.map((message) => ({ ...message })),
  };
}

/** In-memory stub `AgentRuntime` for Slice 1 protocol and client development. */
export function createStubAgentRuntime(options: StubAgentRuntimeOptions = {}): AgentRuntime {
  const mainThreadId = options.threadId ?? DEFAULT_MAIN_THREAD_ID;
  const agentName = options.agentName ?? DEFAULT_MAIN_AGENT_NAME;
  const formatReply =
    options.replyText ?? ((prompt: string) => `Stub ${agentName} received: ${prompt}`);
  const now = options.now ?? (() => new Date());

  const messages: ThreadMessage[] = [];
  const interruptions: Interruption[] = [];
  const submissionsByRequest = new Map<string, string>();
  const listeners = new Set<(delta: ThreadDeltaEvent) => void>();
  let seq = 0;
  let submissionCounter = 0;
  let messageCounter = 0;

  function currentSnapshot(): ThreadSnapshot {
    return {
      ...cloneSnapshot({
        id: mainThreadId,
        agentName,
        status: "idle",
        messages,
      }),
      ...(interruptions.length > 0 ? { interruptions: interruptions.map((i) => ({ ...i })) } : {}),
    };
  }

  function emitDelta(event: DeltaEvent): void {
    seq += 1;
    const payload: ThreadDeltaEvent = {
      threadId: mainThreadId,
      seq,
      event,
    };
    for (const listener of listeners) {
      listener(payload);
    }
  }

  return {
    getSnapshot(threadId = mainThreadId): Promise<ThreadSnapshot> {
      if (threadId !== mainThreadId) {
        return Promise.reject(
          new AgentRuntimeError("unknown_thread", `Unknown thread "${threadId}".`, { threadId }),
        );
      }
      return Promise.resolve(currentSnapshot());
    },

    subscribeThread(
      threadId: string,
      listener: (delta: ThreadDeltaEvent) => void,
    ): Promise<ThreadSubscription> {
      if (threadId !== mainThreadId) {
        return Promise.reject(
          new AgentRuntimeError("unknown_thread", `Unknown thread "${threadId}".`, { threadId }),
        );
      }
      listeners.add(listener);
      return Promise.resolve({
        snapshot: currentSnapshot(),
        seq,
        unsubscribe: () => {
          listeners.delete(listener);
        },
      });
    },

    submit(input: SubmitInput): Promise<SubmitResult> {
      if (input.threadId !== mainThreadId) {
        return Promise.reject(
          new AgentRuntimeError("unknown_thread", `Unknown thread "${input.threadId}".`, {
            threadId: input.threadId,
            requestId: input.requestId,
          }),
        );
      }

      const dedupeKey = `${input.threadId}:${input.requestId}`;
      const existingSubmissionId = submissionsByRequest.get(dedupeKey);
      if (existingSubmissionId !== undefined) {
        return Promise.resolve({
          threadId: input.threadId,
          requestId: input.requestId,
          submissionId: existingSubmissionId,
          deduplicated: true,
        });
      }

      submissionCounter += 1;
      const submissionId = `sub-${String(submissionCounter)}`;
      submissionsByRequest.set(dedupeKey, submissionId);

      const timestamp = now().toISOString();
      messageCounter += 1;
      const ownerMessageId = `msg-${String(messageCounter)}`;
      messages.push({
        id: ownerMessageId,
        role: "owner",
        text: input.text,
        status: "complete",
        requestId: input.requestId,
        createdAt: timestamp,
      });

      messageCounter += 1;
      const agentMessageId = `msg-${String(messageCounter)}`;
      const reply = formatReply(input.text);
      messages.push({
        id: agentMessageId,
        role: "agent",
        text: reply,
        status: "complete",
        createdAt: timestamp,
      });

      queueMicrotask(() => {
        emitDelta({
          kind: "turn_start",
          messageId: ownerMessageId,
          role: "owner",
          text: input.text,
          requestId: input.requestId,
          createdAt: timestamp,
        });
        emitDelta({
          kind: "turn_finish",
          messageId: ownerMessageId,
          status: "complete",
        });
        emitDelta({
          kind: "turn_start",
          messageId: agentMessageId,
          role: "agent",
          createdAt: timestamp,
        });
        if (reply.length > 0) {
          emitDelta({
            kind: "text_delta",
            messageId: agentMessageId,
            delta: reply,
          });
        }
        emitDelta({
          kind: "turn_finish",
          messageId: agentMessageId,
          status: "complete",
        });
      });

      return Promise.resolve({
        threadId: input.threadId,
        requestId: input.requestId,
        submissionId,
        deduplicated: false,
      });
    },
    recordInterruption(input: RecordInterruptionInput): Promise<{ deduplicated: boolean }> {
      if (input.threadId !== mainThreadId) {
        return Promise.reject(
          new AgentRuntimeError("invalid_state", "Invalid Thread for interruption", {
            threadId: input.threadId,
          }),
        );
      }
      if (interruptions.some((item) => item.requestId === input.interruption.requestId)) {
        return Promise.resolve({ deduplicated: true });
      }
      interruptions.push({ ...input.interruption });
      emitDelta({ kind: "interrupted", interruption: { ...input.interruption } });
      return Promise.resolve({ deduplicated: false });
    },
    recordSpokenExchange(input: RecordSpokenExchangeInput): Promise<RecordSpokenExchangeResult> {
      if (input.threadId !== mainThreadId) {
        return Promise.reject(
          new AgentRuntimeError("invalid_state", "Invalid Thread for spoken exchange", {
            threadId: input.threadId,
          }),
        );
      }
      const key = `spoken:${input.threadId}:${input.requestId}`;
      if (submissionsByRequest.has(key)) {
        return Promise.resolve({ requestId: input.requestId, deduplicated: true });
      }
      submissionCounter += 1;
      submissionsByRequest.set(key, `spoken-${String(submissionCounter)}`);
      const timestamp = now().toISOString();
      if (input.ownerText !== undefined && input.ownerText.trim().length > 0) {
        messageCounter += 1;
        const ownerMsgId = `msg-${String(messageCounter)}`;
        messages.push({
          id: ownerMsgId,
          role: "owner",
          text: input.ownerText,
          status: "complete",
          requestId: input.requestId,
          createdAt: timestamp,
        });
        emitDelta({
          kind: "turn_start",
          messageId: ownerMsgId,
          role: "owner",
          text: input.ownerText,
          requestId: input.requestId,
          createdAt: timestamp,
        });
        emitDelta({ kind: "turn_finish", messageId: ownerMsgId, status: "complete" });
      }
      if (input.agentText !== undefined) {
        messageCounter += 1;
        const agentMsgId = `msg-${String(messageCounter)}`;
        const status = input.partial ? "interrupted" : "complete";
        messages.push({
          id: agentMsgId,
          role: "agent",
          text: input.agentText,
          status,
          createdAt: timestamp,
        });
        emitDelta({
          kind: "turn_start",
          messageId: agentMsgId,
          role: "agent",
          createdAt: timestamp,
        });
        if (input.agentText.length > 0) {
          emitDelta({ kind: "text_delta", messageId: agentMsgId, delta: input.agentText });
        }
        if (status === "interrupted") {
          emitDelta({
            kind: "turn_error",
            messageId: agentMsgId,
            status: "interrupted",
            message: input.agentText.length > 0 ? input.agentText : "Response interrupted.",
          });
        } else {
          emitDelta({ kind: "turn_finish", messageId: agentMsgId, status: "complete" });
        }
      }
      if (input.interruption !== undefined) {
        const entry: Interruption = {
          requestId: input.requestId,
          afterSentence: input.interruption.afterSentence,
          offset: input.interruption.offset,
          ...(input.partial ? { partial: true } : {}),
          ...(input.uncertain ? { uncertain: true } : {}),
        };
        if (!interruptions.some((item) => item.requestId === entry.requestId)) {
          interruptions.push(entry);
          emitDelta({ kind: "interrupted", interruption: entry });
        }
      }
      return Promise.resolve({ requestId: input.requestId, deduplicated: false });
    },
    waitForIdle: async () => {},
  };
}
