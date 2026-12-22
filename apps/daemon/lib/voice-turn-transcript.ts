/** How long after the last speech an engine may stay silent before its turn ends without a reply. */
const UNANSWERED_TURN_MS = 3000;
/** How long the recognizer may take to answer a commit; it usually needs a fifth of a second. */
const UNANSWERED_COMMIT_MS = 10_000;

export interface TurnTranscriptOptions {
  /** Asks the recognizer for the rest of the words; `committed` says it gave them all. */
  commit: () => void;
  onPartial: (text: string) => void;
  /** The whole turn's words; empty when the recognizer heard none. */
  onFinal: (text: string) => void;
  /** The recognizer stopped answering, so no turn can end any more. */
  onStuck: () => void;
  unansweredTurnMs?: number;
}

interface Turn {
  parts: string[];
  /** Commits of this turn the recognizer has not answered. */
  unanswered: number;
  ended: boolean;
}

/**
 * Joins a separate recognizer's words to the turns of a realtime engine that does not transcribe
 * the Profile. The engine reports every stretch of speech, and a turn may hold several with pauses
 * between them; the turn ends when the engine starts its reply, or stays silent.
 */
export function createTurnTranscript(options: TurnTranscriptOptions) {
  /** Turns whose words are not all in yet, oldest first; only the last may still be open. */
  const turns: Turn[] = [];
  /** The turn of each unanswered commit: the recognizer answers them in order. */
  const commits: Turn[] = [];
  let open: Turn | undefined;
  let speaking = false;
  let turnTimer: NodeJS.Timeout | undefined;
  let commitTimer: NodeJS.Timeout | undefined;

  const watchCommits = () => {
    clearTimeout(commitTimer);
    if (commits.length === 0) return;
    commitTimer = setTimeout(options.onStuck, UNANSWERED_COMMIT_MS);
    commitTimer.unref();
  };

  const commit = (turn: Turn) => {
    turn.unanswered += 1;
    commits.push(turn);
    if (commits.length === 1) watchCommits();
    options.commit();
  };

  const settle = () => {
    for (let turn = turns[0]; turn?.ended === true && turn.unanswered === 0; turn = turns[0]) {
      turns.shift();
      options.onFinal(turn.parts.join(" "));
      // The next turn's speech began before these words arrived.
      if (turns[0] !== undefined) options.onPartial(turns[0].parts.join(" "));
    }
  };

  const end = () => {
    clearTimeout(turnTimer);
    if (open === undefined) return;
    const turn = open;
    open = undefined;
    turn.ended = true;
    if (speaking) {
      speaking = false;
      commit(turn);
    }
    settle();
  };

  return {
    speechStarted(): void {
      clearTimeout(turnTimer);
      speaking = true;
      if (open === undefined) {
        open = { parts: [], unanswered: 0, ended: false };
        turns.push(open);
      }
      // Said at once, before any word is recognized, so a reply is held until the turn is routed.
      if (turns[0] === open) options.onPartial(open.parts.join(" "));
    },

    speechStopped(): void {
      if (!speaking || open === undefined) return;
      speaking = false;
      commit(open);
      clearTimeout(turnTimer);
      turnTimer = setTimeout(end, options.unansweredTurnMs ?? UNANSWERED_TURN_MS);
      turnTimer.unref();
    },

    /**
     * The engine started its reply. Its speech detector may not have reported the end of speech
     * yet, and may never: the Profile's audio is withheld as echo while a reply plays.
     */
    replyStarted: end,

    partial(text: string): void {
      if (open !== undefined && turns[0] === open) {
        options.onPartial([...open.parts, text].join(" "));
      }
    },

    heard(text: string): void {
      if (text.length > 0) (commits[0] ?? open)?.parts.push(text);
    },

    committed(): void {
      const turn = commits.shift();
      if (turn === undefined) return;
      turn.unanswered -= 1;
      watchCommits();
      settle();
    },

    close(): void {
      clearTimeout(turnTimer);
      clearTimeout(commitTimer);
    },
  };
}
