/** How long after the last speech an engine may stay silent before its turn ends without a reply. */
const UNANSWERED_TURN_MS = 3000;

export interface TurnTranscriptOptions {
  /** Asks the recognizer for the rest of the words; `committed` says it gave them all. */
  commit: () => void;
  onPartial: (text: string) => void;
  /** The whole turn's words; empty when the recognizer heard none. */
  onFinal: (text: string) => void;
  unansweredTurnMs?: number;
}

/**
 * Joins a separate recognizer's words to the turns of a realtime engine that does not transcribe
 * the Profile. The engine reports every stretch of speech, and a turn may hold several with pauses
 * between them; the turn ends when the engine starts its reply, or stays silent.
 */
export function createTurnTranscript(options: TurnTranscriptOptions) {
  let parts: string[] = [];
  /** The open turn has speech. */
  let open = false;
  let speaking = false;
  let ended = false;
  /** Speech of the next turn began before the ended one's words arrived. */
  let nextStarted = false;
  /** Commits the recognizer has not answered. */
  let unanswered = 0;
  let timer: NodeJS.Timeout | undefined;

  const commit = () => {
    unanswered += 1;
    options.commit();
  };

  const settle = () => {
    if (!ended || unanswered > 0) return;
    const text = parts.join(" ");
    parts = [];
    ended = false;
    open = nextStarted;
    nextStarted = false;
    options.onFinal(text);
    if (open) options.onPartial("");
  };

  const end = () => {
    clearTimeout(timer);
    if (!open || ended) return;
    ended = true;
    if (speaking) {
      speaking = false;
      commit();
    }
    settle();
  };

  return {
    speechStarted(): void {
      clearTimeout(timer);
      speaking = true;
      if (ended) {
        nextStarted = true;
        return;
      }
      open = true;
      // Said at once, before any word is recognized, so a reply is held until the turn is routed.
      options.onPartial(parts.join(" "));
    },

    speechStopped(): void {
      if (!speaking) return;
      speaking = false;
      commit();
      clearTimeout(timer);
      timer = setTimeout(end, options.unansweredTurnMs ?? UNANSWERED_TURN_MS);
      timer.unref();
    },

    /**
     * The engine started its reply. Its speech detector may not have reported the end of speech
     * yet, and may never: the Profile's audio is withheld as echo while a reply plays.
     */
    replyStarted: end,

    partial(text: string): void {
      if (open && !ended) options.onPartial([...parts, text].join(" "));
    },

    heard(text: string): void {
      if (open && text.length > 0) parts.push(text);
    },

    committed(): void {
      if (unanswered === 0) return;
      unanswered -= 1;
      settle();
    },

    close(): void {
      clearTimeout(timer);
    },
  };
}
