import type { Approval, VoiceApprovalRefusalCode, VoiceSpokenLanguage } from "@alfred/protocol";
import { refusalMessage, type VoiceApprovalController } from "./voice-approval.ts";

/** Why a spoken decision ended, as the `approval_window` frame reports it. */
export type DecisionEnd =
  | VoiceApprovalRefusalCode
  | "decided"
  | "decided_elsewhere"
  | "refused"
  | "cancelled"
  | "call_ended"
  | "safety_stop"
  | "ended";

export interface RealtimeDecisionOptions {
  approvals: VoiceApprovalController;
  profileId: string;
  /** The call: the voice session its decision windows are bound to. */
  callId: string;
  threadId: string;
  /** Whether the call's voice provider speaks exact words; the read-back must be exact. */
  canSpeakVerbatim: boolean;
  /** Speaks exact words; resolves once they were handed to the provider. */
  speak: (text: string, language: VoiceSpokenLanguage) => Promise<void>;
  /** Sends one frame to the Profile's device. */
  send: (frame: Record<string, unknown>) => void;
  /** Capture must stop at once: the pending call needs a password. */
  stopCapture: () => void;
  /** The decision is over: ordinary dialogue and waiting results may resume. */
  onDone: () => void;
  /** Whether the Profile's microphone is muted. */
  isMuted: () => boolean;
}

export type RealtimeDecision = ReturnType<typeof createRealtimeDecision>;

/**
 * Runs hands-free Approvals inside a realtime call through the same policy and consent path as
 * classic Voice mode. A pending Approval is read back exactly; only then does a short decision
 * window open, bound to this Profile, call, Thread, Approval and argument digest. While a decision
 * is being read or is open, ordinary dialogue waits. A tap, expiry, mute or change ends it.
 */
export function createRealtimeDecision(options: RealtimeDecisionOptions) {
  const { approvals, profileId, callId, threadId } = options;
  approvals.beginSession(callId, profileId, options.isMuted());
  const unsubscribeStop = approvals.onStopCapture(callId, options.stopCapture);

  type Phase =
    | { kind: "idle" }
    | { kind: "reading"; approval: Approval }
    | {
        kind: "open";
        approval: Approval;
        windowId: string;
        language: VoiceSpokenLanguage;
        timer: NodeJS.Timeout;
        unsubscribe: () => void;
        /** Listens again for the window closing elsewhere. */
        listen: () => () => void;
      };
  let phase: Phase = { kind: "idle" };
  let closed = false;
  /** A spoken decision is being checked: further words wait for its outcome. */
  let deciding = false;
  /** The phase now: a tap, mute or cancel may change it while words are spoken. */
  const current = (): Phase => phase;
  const isClosed = () => closed;

  const describe = (approval: Approval) => ({
    approvalId: approval.id,
    digest: approval.digest,
    threadId,
    toolLabel: approval.toolLabel,
  });

  /** Ends the decision; nothing more is decided by voice for it. */
  const finish = (reason: DecisionEnd) => {
    if (phase.kind === "idle") return;
    const { approval } = phase;
    if (phase.kind === "open") {
      clearTimeout(phase.timer);
      phase.unsubscribe();
    }
    phase = { kind: "idle" };
    if (!closed)
      options.send({ type: "approval_window", state: "closed", reason, ...describe(approval) });
  };

  /** Ends the decision, says why, then lets ordinary dialogue resume. */
  const finishSaying = async (
    reason: DecisionEnd,
    message: string | undefined,
    language: VoiceSpokenLanguage,
  ) => {
    finish(reason);
    if (message !== undefined && !closed)
      await options.speak(message, language).catch(() => undefined);
    if (!closed) options.onDone();
  };

  return {
    /** A decision is being read back or is open: ordinary dialogue waits. */
    active: () => phase.kind !== "idle",

    /**
     * Offers the first pending Approval for a spoken decision. Returns false when voice cannot
     * take it (the caption announcement and the touch controls remain), true once handled.
     */
    async ask(pending: readonly Approval[], language: VoiceSpokenLanguage): Promise<boolean> {
      const approval = pending[0];
      if (closed || approval === undefined) return false;
      if (phase.kind !== "idle") return true;
      if (!options.canSpeakVerbatim) return false;
      const request = {
        voiceSessionId: callId,
        threadId,
        approvalId: approval.id,
        digest: approval.digest,
        language,
        muted: options.isMuted(),
      };
      const check = approvals.checkPrompt(profileId, request);
      if (check.kind === "forbidden") return false;
      if (check.kind === "ineligible") {
        options.send({
          type: "approval_window",
          state: "unavailable",
          status: check.payload.status,
          reason: check.reason,
          message: check.payload.message,
          ...describe(approval),
        });
        if (check.reason !== "muted" && check.reason !== "password_required") {
          await options
            .speak(check.payload.message ?? "", check.payload.language)
            .catch(() => undefined);
        }
        return true;
      }

      phase = { kind: "reading", approval };
      options.send({
        type: "approval_window",
        state: "reading",
        promptText: check.promptText,
        language: check.language,
        ...describe(approval),
      });
      await options.speak(check.promptText, check.language).catch(() => undefined);
      // A tap, mute, cancel or the end of the call may have come while it was read.
      const afterReading = current();
      if (
        isClosed() ||
        afterReading.kind !== "reading" ||
        afterReading.approval.id !== approval.id
      ) {
        return true;
      }

      const opened = approvals.openWindow(profileId, request, check.language, check.promptText);
      if (opened.kind === "unavailable") {
        await finishSaying(
          "approval_unavailable",
          refusalMessage("approval_unavailable", check.language),
          check.language,
        );
        return true;
      }
      const listen = (windowId: string) =>
        approvals.onWindowClosed(windowId, () => {
          // Decided elsewhere (a tap, another device) or changed: stop listening for it.
          if (phase.kind === "open" && phase.windowId === windowId) {
            void finishSaying("decided_elsewhere", undefined, check.language);
          }
        });
      const timer = setTimeout(() => {
        void finishSaying(
          "window_expired",
          refusalMessage("window_expired", check.language),
          check.language,
        );
      }, opened.expiresInMs);
      timer.unref();
      phase = {
        kind: "open",
        approval,
        windowId: opened.windowId,
        language: check.language,
        timer,
        unsubscribe: listen(opened.windowId),
        listen: () => listen(opened.windowId),
      };
      options.send({
        type: "approval_window",
        state: "open",
        windowId: opened.windowId,
        expiresInMs: opened.expiresInMs,
        language: check.language,
        ...describe(approval),
      });
      return true;
    },

    /**
     * The Profile's final words while a decision is read back or open. Only an open window
     * decides; words over the read-back decide nothing.
     */
    async hear(transcript: string, language: VoiceSpokenLanguage): Promise<void> {
      if (phase.kind !== "open" || deciding) return;
      const { approval, windowId } = phase;
      // This decision closes the window itself: that is not a decision made elsewhere.
      phase.unsubscribe();
      deciding = true;
      const outcome = await approvals
        .decideSpoken(profileId, {
          voiceSessionId: callId,
          windowId,
          threadId,
          approvalId: approval.id,
          digest: approval.digest,
          transcript,
          isFinal: true,
          source: "asr_final",
          language,
        })
        .finally(() => {
          deciding = false;
        });
      const decided = outcome.body;
      options.send({
        type: "approval_decision",
        ...decided,
        threadId,
        toolLabel: approval.toolLabel,
      });
      // Answered in the language the Profile spoke; the window may have closed meanwhile.
      const spokenIn = language;
      if (decided.accepted) {
        await finishSaying("decided", decided.message, spokenIn);
        return;
      }
      const afterDeciding = current();
      if (
        decided.clarify === true &&
        afterDeciding.kind === "open" &&
        afterDeciding.windowId === windowId
      ) {
        // Unclear, or remembering is not allowed: say so and keep the window open.
        afterDeciding.unsubscribe = afterDeciding.listen();
        await options.speak(decided.message, spokenIn).catch(() => undefined);
        return;
      }
      if (decided.reason === "password_required") {
        // Capture stopped; the password is entered on screen.
        await finishSaying(decided.reason, undefined, spokenIn);
        return;
      }
      await finishSaying(decided.reason ?? "refused", decided.message, spokenIn);
    },

    /** The Profile muted or unmuted; a muted microphone never decides and is never reopened. */
    setMuted(muted: boolean): void {
      approvals.setSessionMuted(callId, profileId, muted);
      if (muted && phase.kind !== "idle") {
        finish("muted");
        options.onDone();
      }
    },

    /** The Profile cancelled the work or stopped the call: the decision ends unanswered. */
    abandon(reason: DecisionEnd): void {
      if (phase.kind === "idle") return;
      finish(reason);
      options.onDone();
    },

    close(): void {
      if (closed) return;
      finish("ended");
      closed = true;
      unsubscribeStop();
      approvals.endSession(callId);
    },
  };
}
