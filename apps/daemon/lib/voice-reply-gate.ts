import type { NormalizedVoiceEvent } from "@alfred/protocol";
import type { SpokenRoute } from "./voice-work-router.ts";

/** The reason the daemon gives when it cancels the voice model's reply to a routed turn. */
export const ROUTED_CANCEL_REASON = "routed_by_daemon";

/** The most reply events held while a transcript is pending; beyond it they are dropped. */
const MAX_HELD_EVENTS = 512;

export interface ReplyGateOptions {
  /** Cancels the voice model's reply at the provider. */
  cancel: () => void;
}

/** Whether an `interrupted` event came from the provider or the daemon, not from the Profile. */
function providerInterrupt(event: NormalizedVoiceEvent): boolean {
  return (
    event.type === "interrupted" &&
    (event.reason === undefined || event.reason === ROUTED_CANCEL_REASON)
  );
}

/**
 * Decides which of the voice model's own reply events reach the device and the Thread. A reply
 * that starts while the Profile's transcript is still pending is held until the turn is routed;
 * a reply to a turn the daemon routes elsewhere (to the Agent, a clarifying question, or nothing)
 * is cancelled once it starts and withheld until the provider says it ended. A barge-in always
 * passes.
 */
export function createReplyGate(options: ReplyGateOptions) {
  /** The Profile is speaking and the transcript is not final yet. */
  let transcriptPending = false;
  /** The latest turn went elsewhere; its reply has not started. */
  let awaitingReply = false;
  /** The withheld reply was cancelled; the provider has not said it ended. */
  let cancelling = false;
  /** The cancellation's own late `interrupted` is still to come. */
  let swallowInterrupt = false;
  const held: NormalizedVoiceEvent[] = [];

  function admit(event: NormalizedVoiceEvent): "pass" | "drop" | "hold" {
    const reply =
      event.type === "response_delta" ||
      event.type === "audio_out" ||
      event.type === "response_done" ||
      providerInterrupt(event);
    if (!reply) return "pass";
    if (transcriptPending) {
      if (held.length >= MAX_HELD_EVENTS) return "drop";
      held.push(event);
      return "hold";
    }
    if (cancelling) {
      if (event.type === "response_done") cancelling = false;
      return "drop";
    }
    if (awaitingReply) {
      if (event.type === "response_done") {
        awaitingReply = false;
      } else if (event.type !== "interrupted") {
        awaitingReply = false;
        cancelling = true;
        swallowInterrupt = true;
        options.cancel();
      }
      return "drop";
    }
    if (event.type === "interrupted" && swallowInterrupt) {
      swallowInterrupt = false;
      return "drop";
    }
    return "pass";
  }

  return {
    admit,

    /** The provider heard the Profile start a turn whose transcript is not final yet. */
    speechHeard(): void {
      transcriptPending = true;
    },

    /**
     * The Profile's turn was routed. Returns held reply events to replay, for small talk; for any
     * other route they are withheld, cancelling the reply if it had started.
     */
    routed(route: SpokenRoute["route"]): NormalizedVoiceEvent[] {
      transcriptPending = false;
      swallowInterrupt = false;
      const pending = held.splice(0);
      if (route === "conversation") {
        awaitingReply = false;
        return pending.filter((event) => admit(event) === "pass");
      }
      awaitingReply = true;
      for (const event of pending) admit(event);
      return [];
    },

    /** Capture stopped: nothing held may play later. */
    reset(): void {
      transcriptPending = false;
      held.length = 0;
    },
  };
}
