import type { Approval, VoiceSpokenLanguage } from "@alfred/protocol";
import {
  AgentRuntimeError,
  type AgentRuntime,
  type RequestCancellation,
  type ThreadDeltaEvent,
} from "./agent-runtime.ts";
import {
  planGroundedDelivery,
  type GroundedDelivery,
  type SpokenWorkOutcome,
} from "./voice-grounded-delivery.ts";
import { createVoiceDeliveryQueue } from "./voice-delivery-queue.ts";
import { spokenRequestStatus } from "./voice-request-status.ts";
import type { OpenSpokenRequest } from "./voice-spoken-control.ts";

export { surfaceTakeaway } from "./voice-request-status.ts";

const RECENTLY_SPOKEN_LIMIT = 12;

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
  /**
   * Whether the conversation is at a natural pause: the Profile is not speaking and Alfred is not
   * talking. Results wait until it is. Absent: always.
   */
  isPause?: () => boolean;
  /**
   * Offers pending Approvals for a hands-free spoken decision when their announcement is due.
   * Resolves true when it took them over (read back and listened for), false to announce them.
   */
  askDecision?: (approvals: Approval[], language: VoiceSpokenLanguage) => Promise<boolean>;
}

/**
 * Where one spoken request stands. Work (`submitting` … `answered_with`) is tracked apart from
 * delivery: a settled request's result may still wait for a pause.
 */
type RequestPhase =
  | "submitting"
  | "submitted"
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled"
  | "superseded"
  | "answered_with";

const OPEN_PHASES = new Set<RequestPhase>([
  "submitting",
  "submitted",
  "queued",
  "running",
  "waiting_for_approval",
]);

interface TrackedRequest {
  turnId: string;
  /** The Profile's words as submitted. */
  text: string;
  /** The same words normalized, to recognize the utterance reported again. */
  words: string;
  language: VoiceSpokenLanguage;
  phase: RequestPhase;
  /** Approved calls made for it, whose effects a cancellation cannot undo. */
  effects: string[];
  /** The Approvals a decision was announced for, so it is said once. */
  announced: Set<string>;
}

/** What stopping one request left: whether it had finished, and approved changes that ran. */
interface StopOutcome {
  done: boolean;
  effects: string[];
}

interface PendingSpeech {
  turnId: string;
  language: VoiceSpokenLanguage;
  frame: Record<string, unknown>;
  speech?: string;
  /** Pending Approvals this delivery announces. */
  approvals?: Approval[];
}

const WORDING = {
  acknowledged: {
    en: (agent: string) => `I've asked ${agent}.`,
    it: (agent: string) => `Ho chiesto a ${agent}.`,
  },
  decision: {
    en: (agent: string, action: string) => `${agent} needs your decision: ${action}.`,
    it: (agent: string, action: string) => `${agent} ha bisogno della tua decisione: ${action}.`,
  },
  cancelled: { en: "Cancelled.", it: "Annullato." },
  alreadyDone: { en: "That was already done.", it: "Era già fatto." },
  cannotCancel: {
    en: "I can't cancel that from here.",
    it: "Non posso annullarlo da qui.",
  },
  nothingToCancel: {
    en: "Nothing is being worked on right now.",
    it: "Non c'è niente in corso.",
  },
  irreversible: {
    en: (actions: string) => `Already done, and it can't be undone: ${actions}.`,
    it: (actions: string) => `Già fatto, e non si può annullare: ${actions}.`,
  },
  correcting: {
    en: (agent: string) => `Got it, I've told ${agent}.`,
    it: (agent: string) => `Ricevuto, l'ho detto a ${agent}.`,
  },
} as const;

/** The words the Agent gets for a correction of an earlier spoken request. */
function correctionText(original: string, correction: string): string {
  return `Correction to my earlier request "${original}": ${correction}`;
}

/**
 * Hands spoken requests to the Thread's Agent, tracks each one from admission to its outcome, and
 * delivers what the Agent produced at the next natural pause. Each originating utterance is
 * submitted at most once, through the Agent runtime's normal admission and queue rules; the Profile
 * hears that it was submitted only once the Thread admitted it. A pending decision is announced
 * before results; a cancelled or replaced request's result is never said. Tools only ever run
 * inside the Agent runtime, and admitted work stays in the Thread when the call ends.
 */
export function createVoiceAgentWork(options: VoiceAgentWorkOptions) {
  const { runtime, threadId, callId, agentName } = options;
  const requests = new Map<string, TrackedRequest>();
  const queue = createVoiceDeliveryQueue<PendingSpeech>();
  const recentlySpoken: string[] = [];
  let subscription: Promise<{ unsubscribe(): void } | undefined> | undefined;
  let closed = false;
  /** Read through a call so a close during an await is seen. */
  const isClosed = () => closed;
  let passes: Promise<void> = Promise.resolve();
  let flushing = false;
  const atPause = () => options.isPause?.() ?? true;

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

  /** Moves a request to `phase` and tells the device, once per change. */
  const enter = (
    requestId: string,
    request: TrackedRequest,
    phase: RequestPhase,
    extra: Record<string, unknown> = {},
  ) => {
    if (request.phase === phase) return;
    request.phase = phase;
    if (closed) return;
    options.send({
      type: "work_status",
      requestId,
      turnId: request.turnId,
      status: phase,
      ...extra,
    });
  };

  /** Says what waits for a pause, one at a time, while the conversation stays paused. */
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    try {
      while (!isClosed() && queue.size() > 0 && atPause()) {
        const next = queue.take();
        if (next === undefined) break;
        const { frame, speech, language, approvals } = next.payload;
        options.send(frame);
        const decided =
          approvals !== undefined && options.askDecision !== undefined
            ? await options.askDecision(approvals, language).catch(() => false)
            : false;
        if (!decided && speech !== undefined) await say(speech, language);
      }
    } finally {
      flushing = false;
    }
  };

  const queueResult = (requestId: string, request: TrackedRequest, delivery: GroundedDelivery) => {
    remember(delivery.display);
    queue.enqueue({
      requestId,
      kind: "result",
      payload: {
        turnId: request.turnId,
        language: request.language,
        frame: {
          type: "work_result",
          requestId,
          turnId: request.turnId,
          outcome: delivery.outcome,
          display: delivery.display,
          ...(delivery.speech === undefined ? {} : { speech: delivery.speech }),
        },
        ...(delivery.speech === undefined ? {} : { speech: delivery.speech.text }),
      },
    });
  };

  const plan = (request: TrackedRequest, outcome: SpokenWorkOutcome) =>
    planGroundedDelivery({
      outcome,
      agentName,
      language: request.language,
      canSpeakVerbatim: options.canSpeakVerbatim,
    });

  const settle = async (
    requestId: string,
    request: TrackedRequest,
    outcome: Extract<SpokenWorkOutcome, { status: "completed" | "failed" }>,
  ) => {
    enter(requestId, request, outcome.status);
    const completed =
      outcome.status === "completed"
        ? {
            ...outcome,
            rendition: await runtime.spokenRendition?.(threadId, requestId).catch(() => undefined),
          }
        : outcome;
    // The confirmed result and its Surface are in live context before any follow-up is answered.
    await options.refreshContext().catch(() => undefined);
    // A cancellation or correction may have come while the context was refreshed.
    if (request.phase !== outcome.status) return;
    queueResult(requestId, request, plan(request, completed));
  };

  const announceDecision = (requestId: string, request: TrackedRequest, approvals: Approval[]) => {
    const fresh = approvals.filter((approval) => !request.announced.has(approval.id));
    if (fresh.length === 0) return;
    for (const approval of fresh) request.announced.add(approval.id);
    const caption = WORDING.decision[request.language](
      agentName,
      fresh.map((approval) => approval.toolLabel).join(", "),
    );
    queue.enqueue({
      requestId,
      kind: "decision",
      payload: {
        turnId: request.turnId,
        language: request.language,
        frame: {
          type: "work_status",
          requestId,
          turnId: request.turnId,
          status: "waiting_for_approval",
          caption,
          approvalIds: fresh.map((approval) => approval.id),
        },
        speech: caption,
        approvals: fresh,
      },
    });
  };

  /** Follows every open request in the Thread, then says what is due if the call is paused. */
  const track = async () => {
    if (closed) return;
    const open = [...requests].filter(
      ([, request]) => OPEN_PHASES.has(request.phase) && request.phase !== "submitting",
    );
    if (open.length > 0) {
      const snapshot = await runtime.getSnapshot(threadId);
      for (const [requestId, request] of open) {
        if (!OPEN_PHASES.has(request.phase)) continue;
        const status = spokenRequestStatus(snapshot, requestId);
        if (status.status === "completed" || status.status === "failed") {
          await settle(requestId, request, status.outcome);
        } else if (status.status === "answered_with") {
          // The Agent answered it together with a later request, whose result says it all.
          enter(requestId, request, "answered_with", { with: status.requestId });
        } else if (status.status === "waiting_for_approval") {
          enter(requestId, request, "waiting_for_approval");
          announceDecision(requestId, request, status.approvals);
        } else if (status.status !== "submitted") {
          enter(requestId, request, status.status);
        }
      }
    }
    await flush();
  };

  /** Runs one tracking pass after the ones already queued, never two at once. */
  const queuePass = () => {
    passes = passes.then(track).catch(() => undefined);
    return passes;
  };

  /**
   * An approved call belongs to the oldest request still open: the Thread runs them in order, and
   * the tracked phase may not have caught up with the run yet.
   */
  const noteApproved = (delta: ThreadDeltaEvent) => {
    if (delta.event.kind !== "approval" || delta.event.approval.status !== "approved") return;
    const working = [...requests.values()].find(
      (request) => OPEN_PHASES.has(request.phase) && request.phase !== "submitting",
    );
    const label = delta.event.approval.toolLabel;
    if (working !== undefined && !working.effects.includes(label)) working.effects.push(label);
  };

  const watch = () => {
    subscription ??= runtime
      .subscribeThread(threadId, (delta) => {
        noteApproved(delta);
        void queuePass();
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

  /** The request id a spoken turn gets, stable for the originating utterance. */
  const requestIdFor = (turnId: string): string => `voice:${callId}:${turnId}`;

  /**
   * Stops one request's work and its result. Returns what the Profile is told about it, or
   * undefined when there is nothing to add.
   */
  const stopRequest = async (
    requestId: string,
    phase: "cancelled" | "superseded",
  ): Promise<StopOutcome | undefined> => {
    const request = requests.get(requestId);
    if (request === undefined) return undefined;
    // Finished already: its result, if still waiting, is said as usual.
    if (!OPEN_PHASES.has(request.phase)) return { done: true, effects: request.effects };
    if (runtime.cancelRequest === undefined) throw new Error("cancel_unsupported");
    const before = request.phase;
    // The device hears about it straight away; what the runtime did follows.
    enter(requestId, request, phase);
    let result: RequestCancellation;
    try {
      result = await runtime.cancelRequest(threadId, requestId);
    } catch (error) {
      // Not cancelled: the work goes on and its result is still said.
      enter(requestId, request, before);
      void queuePass();
      throw error;
    }
    queue.suppress(requestId);
    const done = result === "settled";
    if (!isClosed()) {
      options.send({
        type: "work_status",
        requestId,
        turnId: request.turnId,
        status: phase,
        cancellation: result,
        ...(request.effects.length === 0 ? {} : { effects: request.effects }),
      });
    }
    return { done, effects: request.effects };
  };

  /** What the Profile hears about stopped work: done already, effects that remain, or cancelled. */
  const disclosure = (language: VoiceSpokenLanguage, outcomes: StopOutcome[]): string => {
    const effects = [...new Set(outcomes.flatMap((outcome) => outcome.effects))];
    if (effects.length > 0) return WORDING.irreversible[language](effects.join(", "));
    if (outcomes.length > 0 && outcomes.every((outcome) => outcome.done)) {
      return WORDING.alreadyDone[language];
    }
    return WORDING.cancelled[language];
  };

  const admit = async (
    turnId: string,
    text: string,
    language: VoiceSpokenLanguage,
    acknowledgment: string = WORDING.acknowledged[language](agentName),
  ): Promise<void> => {
    const requestId = requestIdFor(turnId);
    if (closed || requests.has(requestId)) return;
    // A provider without utterance ids may report one utterance twice: while the same words are
    // still being worked on, they are the same request.
    const words = text.trim().toLowerCase();
    const repeated = [...requests.values()].some(
      (open) => OPEN_PHASES.has(open.phase) && open.words === words,
    );
    if (repeated) return;
    const request: TrackedRequest = {
      turnId,
      text: text.trim(),
      words,
      language,
      phase: "submitting",
      effects: [],
      announced: new Set(),
    };
    requests.set(requestId, request);
    await watch();
    try {
      await runtime.submit({ threadId, requestId, text, spoken: true });
    } catch (error) {
      request.phase = "rejected";
      queueResult(
        requestId,
        request,
        plan(request, {
          status: "rejected",
          reason:
            error instanceof AgentRuntimeError || error instanceof Error
              ? error.message
              : "The request was not admitted.",
        }),
      );
      await flush();
      return;
    }
    if (isClosed()) return;
    enter(requestId, request, "submitted", { caption: acknowledgment });
    await say(acknowledgment, language);
    await queuePass();
  };

  return {
    requestIdFor,

    /** Texts Alfred said or showed recently in this call, for echo detection. */
    recentlySpoken(): readonly string[] {
      return recentlySpoken;
    },

    /** Notes words Alfred spoke itself, such as a clarification question. */
    noteSpoken(text: string): void {
      remember(text);
    },

    /** Spoken requests still being worked on, oldest first, as the Profile said them. */
    open(): OpenSpokenRequest[] {
      return [...requests]
        .filter(([, request]) => OPEN_PHASES.has(request.phase))
        .map(([requestId, request]) => ({ requestId, text: request.text }));
    },

    /**
     * Submits the Profile's own words from one utterance to the Agent, once. Resolves when the
     * Thread admitted or refused it; delivery follows on its own, at a pause.
     */
    admit: (turnId: string, text: string, language: VoiceSpokenLanguage) =>
      admit(turnId, text, language),

    /**
     * Cancels the work of these spoken requests: queued work is withdrawn, a running one is
     * stopped with its pending Approvals, and their results are never said. Tells the Profile what
     * was cancelled, what was already done, and which approved effects cannot be undone.
     */
    async cancel(requestIds: readonly string[], language: VoiceSpokenLanguage): Promise<void> {
      const outcomes: StopOutcome[] = [];
      try {
        for (const requestId of requestIds) {
          const outcome = await stopRequest(requestId, "cancelled");
          if (outcome !== undefined) outcomes.push(outcome);
        }
      } catch {
        await say(WORDING.cannotCancel[language], language);
        return;
      }
      const words =
        requestIds.length === 0
          ? WORDING.nothingToCancel[language]
          : disclosure(language, outcomes);
      options.send({ type: "work_cancelled", requestIds: [...requestIds], caption: words });
      await say(words, language);
      await queuePass();
    },

    /**
     * Replaces an open request with a corrected one: the earlier request's work is cancelled and
     * its result never said, and the Agent gets the correction as a new request from `turnId`.
     */
    async correct(
      requestId: string,
      correction: string,
      turnId: string,
      language: VoiceSpokenLanguage,
    ): Promise<void> {
      const earlier = requests.get(requestId);
      if (earlier === undefined) return;
      let outcome: StopOutcome | undefined;
      let stopped = true;
      try {
        outcome = await stopRequest(requestId, "superseded");
      } catch {
        // The earlier work goes on; the Agent still gets the correction.
        stopped = false;
      }
      const effects = outcome?.effects ?? [];
      const before = !stopped
        ? `${WORDING.cannotCancel[language]} `
        : effects.length > 0
          ? `${WORDING.irreversible[language](effects.join(", "))} `
          : "";
      const acknowledgment = `${before}${WORDING.correcting[language](agentName)}`;
      await admit(turnId, correctionText(earlier.text, correction), language, acknowledgment);
    },

    /** The conversation paused: say what has been waiting. */
    pause(): void {
      void flush();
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
