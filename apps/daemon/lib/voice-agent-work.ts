import type { A2uiSurface, ThreadSnapshot, VoiceSpokenLanguage } from "@alfred/protocol";
import { AgentRuntimeError, type AgentRuntime } from "./agent-runtime.ts";
import { replyText } from "./voice-reply.ts";
import {
  planGroundedDelivery,
  type GroundedDelivery,
  type SpokenWorkOutcome,
} from "./voice-grounded-delivery.ts";

const MAX_TAKEAWAY_CHARS = 240;
const RECENTLY_SPOKEN_LIMIT = 12;

/** A short, plain takeaway of what a Surface shows: its titles and literal texts, bounded. */
export function surfaceTakeaway(surface: A2uiSurface): string {
  const parts: string[] = [];
  for (const component of surface.components) {
    if (component.component === "Card" && component.title !== undefined) {
      parts.push(component.title);
    } else if (
      (component.component === "Text" || component.component === "Markdown") &&
      typeof component.text === "string"
    ) {
      parts.push(component.text);
    }
  }
  const joined = parts
    .map((part) => part.replace(/\s+/gu, " ").trim())
    .filter((part) => part.length > 0)
    .join(" · ");
  const text = joined.length > 0 ? joined : surface.surfaceId;
  return text.length <= MAX_TAKEAWAY_CHARS
    ? text
    : `${text.slice(0, MAX_TAKEAWAY_CHARS - 1).trimEnd()}…`;
}

/** What one spoken request's Thread shows now, or undefined while it is not finished. */
function outcomeOf(
  snapshot: ThreadSnapshot,
  requestId: string,
): SpokenWorkOutcome | "superseded" | undefined {
  const reply = replyText(snapshot, requestId);
  if (reply === "missing") return undefined;
  if (reply === "superseded") return "superseded";
  if (reply.failed) return { status: "failed", text: reply.text };
  if (!reply.done) return undefined;
  const ownerIndex = snapshot.messages.findLastIndex(
    (message) => message.role === "owner" && message.requestId === requestId,
  );
  const later = snapshot.messages.slice(ownerIndex + 1);
  const nextOwner = later.findIndex((message) => message.role === "owner");
  const surfaces = (nextOwner < 0 ? later : later.slice(0, nextOwner)).flatMap((message) =>
    message.surface === undefined ? [] : [message.surface],
  );
  const surface = surfaces.at(-1);
  return {
    status: "completed",
    text: reply.text,
    ...(surface === undefined ? {} : { surfaceTakeaway: surfaceTakeaway(surface) }),
  };
}

export interface VoiceAgentWorkOptions {
  runtime: AgentRuntime;
  threadId: string;
  callId: string;
  agentName: string;
  /** Whether the call's voice provider speaks exact words. */
  canSpeakVerbatim: boolean;
  /** Feeds the Thread's latest state into the call's live context; resolves once it is sent. */
  refreshContext: () => Promise<void>;
  /** Sends one frame to the Profile's device. */
  send: (frame: Record<string, unknown>) => void;
  /** Speaks exact words through the call's voice provider. */
  speak: (text: string, language: VoiceSpokenLanguage) => Promise<void>;
}

interface TrackedRequest {
  turnId: string;
  language: VoiceSpokenLanguage;
  phase: "submitting" | "submitted" | "waiting_for_approval" | "settled";
}

const ACKNOWLEDGMENTS: Record<VoiceSpokenLanguage, (agent: string) => string> = {
  en: (agent) => `I've asked ${agent}.`,
  it: (agent) => `Ho chiesto a ${agent}.`,
};

/**
 * Hands spoken requests to the Thread's Agent and delivers what it produced. Each originating
 * utterance is submitted at most once, through the Agent runtime's normal admission and queue
 * rules; the Profile hears that it was submitted only once the Thread admitted it. When the work
 * settles, the confirmed result goes into the call's live context first, then Voice mode says and
 * shows the grounded delivery. Tools only ever run inside the Agent runtime.
 */
export function createVoiceAgentWork(options: VoiceAgentWorkOptions) {
  const { runtime, threadId, callId, agentName } = options;
  const requests = new Map<string, TrackedRequest>();
  const recentlySpoken: string[] = [];
  let subscription: Promise<{ unsubscribe(): void } | undefined> | undefined;
  let closed = false;
  /** Read through a call so a close during an await is seen. */
  const isClosed = () => closed;
  let checking: Promise<void> = Promise.resolve();

  const remember = (text: string) => {
    if (text.trim().length === 0) return;
    recentlySpoken.push(text);
    if (recentlySpoken.length > RECENTLY_SPOKEN_LIMIT) recentlySpoken.shift();
  };

  const say = async (text: string, language: VoiceSpokenLanguage) => {
    remember(text);
    if (!options.canSpeakVerbatim || closed) return;
    await options.speak(text, language).catch(() => undefined);
  };

  const deliver = async (
    requestId: string,
    request: TrackedRequest,
    delivery: GroundedDelivery,
  ) => {
    if (closed) return;
    remember(delivery.display);
    options.send({
      type: "work_result",
      requestId,
      turnId: request.turnId,
      outcome: delivery.outcome,
      display: delivery.display,
      ...(delivery.speech === undefined ? {} : { speech: delivery.speech }),
    });
    if (delivery.speech !== undefined) await say(delivery.speech.text, request.language);
  };

  const settle = async (requestId: string, request: TrackedRequest, outcome: SpokenWorkOutcome) => {
    request.phase = "settled";
    const completed =
      outcome.status === "completed"
        ? {
            ...outcome,
            rendition: await runtime.spokenRendition?.(threadId, requestId).catch(() => undefined),
          }
        : outcome;
    // The confirmed result and its Surface are in live context before any follow-up is answered.
    await options.refreshContext().catch(() => undefined);
    await deliver(
      requestId,
      request,
      planGroundedDelivery({
        outcome: completed,
        agentName,
        language: request.language,
        canSpeakVerbatim: options.canSpeakVerbatim,
      }),
    );
  };

  const check = async () => {
    if (closed) return;
    const open = [...requests].filter(
      ([, request]) => request.phase === "submitted" || request.phase === "waiting_for_approval",
    );
    if (open.length === 0) return;
    const snapshot = await runtime.getSnapshot(threadId);
    for (const [requestId, request] of open) {
      const outcome = outcomeOf(snapshot, requestId);
      if (outcome === "superseded") {
        request.phase = "settled";
        options.send({
          type: "work_status",
          requestId,
          turnId: request.turnId,
          status: "superseded",
        });
        continue;
      }
      if (outcome !== undefined) {
        await settle(requestId, request, outcome);
        continue;
      }
      const waiting = (snapshot.approvals ?? []).some((approval) => approval.status === "pending");
      if (waiting && request.phase === "submitted") {
        request.phase = "waiting_for_approval";
        options.send({
          type: "work_status",
          requestId,
          turnId: request.turnId,
          status: "waiting_for_approval",
        });
      }
    }
  };

  const scheduleCheck = () => {
    checking = checking.then(check).catch(() => undefined);
    return checking;
  };

  const watch = () => {
    subscription ??= runtime
      .subscribeThread(threadId, () => {
        void scheduleCheck();
      })
      .then((sub) => {
        if (closed) {
          sub.unsubscribe();
          return undefined;
        }
        return sub;
      })
      .catch(() => undefined);
    return subscription;
  };

  return {
    /** The request id a spoken turn gets, stable for the originating utterance. */
    requestIdFor(turnId: string): string {
      return `voice:${callId}:${turnId}`;
    },

    /** Texts Alfred said or showed recently in this call, for echo detection. */
    recentlySpoken(): readonly string[] {
      return recentlySpoken;
    },

    /** Notes words Alfred spoke itself, such as a clarification question. */
    noteSpoken(text: string): void {
      remember(text);
    },

    /**
     * Submits the Profile's own words from one utterance to the Agent, once. Resolves when the
     * Thread admitted or refused it; delivery follows on its own.
     */
    async admit(turnId: string, text: string, language: VoiceSpokenLanguage): Promise<void> {
      const requestId = this.requestIdFor(turnId);
      if (closed || requests.has(requestId)) return;
      const request: TrackedRequest = { turnId, language, phase: "submitting" };
      requests.set(requestId, request);
      await watch();
      try {
        await runtime.submit({ threadId, requestId, text, spoken: true });
      } catch (error) {
        request.phase = "settled";
        await deliver(
          requestId,
          request,
          planGroundedDelivery({
            outcome: {
              status: "rejected",
              reason:
                error instanceof AgentRuntimeError || error instanceof Error
                  ? error.message
                  : "The request was not admitted.",
            },
            agentName,
            language,
            canSpeakVerbatim: options.canSpeakVerbatim,
          }),
        );
        return;
      }
      if (isClosed()) return;
      request.phase = "submitted";
      const acknowledgment = ACKNOWLEDGMENTS[language](agentName);
      options.send({
        type: "work_status",
        requestId,
        turnId,
        status: "submitted",
        caption: acknowledgment,
      });
      await say(acknowledgment, language);
      await scheduleCheck();
    },

    /** Stops delivering; admitted work stays in the Thread. */
    async close(): Promise<void> {
      closed = true;
      const sub = await subscription;
      sub?.unsubscribe();
    },
  };
}

export type VoiceAgentWork = ReturnType<typeof createVoiceAgentWork>;
