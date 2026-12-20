import type { AgentRuntime } from "./agent-runtime.ts";
import { sentenceEnds, speakableSentences } from "./speakable-text.ts";

interface TrackedTurn {
  turnId: string;
  requestId: string;
  ownerText: string | undefined;
  replyParts: string[];
  audioBytesByEpoch: Map<number, number>;
  lastConfirmedOffset: number;
  lastConfirmedSentence: number;
  hasPlaybackReport: boolean;
  interrupted: boolean;
  persisted: boolean;
}

export interface VoiceTurnLedgerOptions {
  runtime: AgentRuntime;
  threadId: string;
  callId: string;
  onPersisted?: (requestId: string) => void;
}

/**
 * Tracks spoken utterances, streaming reply text, and playback acknowledgments using
 * stable identities so durable Threads preserve complete answers, heard markers,
 * partial interrupted spontaneous turns (with uncertainty when reports are missing),
 * and cross-device chronological order without duplicates across restarts.
 */
export function createVoiceTurnLedger(options: VoiceTurnLedgerOptions) {
  const { runtime, threadId, callId, onPersisted } = options;
  const turns = new Map<string, TrackedTurn>();
  let seq = 0;
  let activeTurnId: string | undefined;

  const currentFullText = (turn: TrackedTurn): string => turn.replyParts.join("");

  const resolveTurn = (
    explicitTurnId?: string,
    explicitRequestId?: string,
  ): TrackedTurn | undefined => {
    if (explicitTurnId !== undefined && turns.has(explicitTurnId)) {
      return turns.get(explicitTurnId);
    }
    if (explicitRequestId !== undefined) {
      for (const turn of turns.values()) {
        if (turn.requestId === explicitRequestId) return turn;
      }
    }
    if (activeTurnId !== undefined) return turns.get(activeTurnId);
    return undefined;
  };

  const ensureTurn = (explicitTurnId?: string): TrackedTurn => {
    const existing = resolveTurn(explicitTurnId);
    if (existing !== undefined) return existing;
    seq += 1;
    const turnId = explicitTurnId ?? `${callId}-turn-${String(seq)}`;
    const turn: TrackedTurn = {
      turnId,
      requestId: `voice-${turnId}`,
      ownerText: undefined,
      replyParts: [],
      audioBytesByEpoch: new Map(),
      lastConfirmedOffset: 0,
      lastConfirmedSentence: -1,
      hasPlaybackReport: false,
      interrupted: false,
      persisted: false,
    };
    turns.set(turnId, turn);
    activeTurnId = turnId;
    return turn;
  };

  const computeSentenceForOffset = (
    fullText: string,
    offset: number,
  ): { afterSentence: number; sentence?: string; clampedOffset: number } => {
    const clampedOffset = Math.max(0, Math.min(offset, fullText.length));
    if (clampedOffset === 0 || fullText.trim().length === 0) {
      return { afterSentence: -1, clampedOffset: 0 };
    }
    const items = speakableSentences(fullText, true);
    const ends = sentenceEnds(fullText, items);
    let afterSentence = -1;
    let lastSentence: string | undefined;
    for (let i = 0; i < ends.length; i++) {
      const endPos = ends[i] ?? 0;
      if (endPos <= clampedOffset) {
        afterSentence = i;
        lastSentence = items[i]?.text.slice(0, 300);
      } else {
        break;
      }
    }
    return {
      afterSentence,
      clampedOffset,
      ...(lastSentence === undefined ? {} : { sentence: lastSentence }),
    };
  };

  const persist = async (
    turn: TrackedTurn,
    params: { agentText: string; partial: boolean; includeInterruption: boolean },
  ) => {
    if (turn.persisted || runtime.recordSpokenExchange === undefined) return;
    turn.persisted = true;
    const uncertain = params.partial && !turn.hasPlaybackReport;
    const { afterSentence, sentence, clampedOffset } = computeSentenceForOffset(
      params.agentText,
      turn.lastConfirmedOffset,
    );
    const resolvedAfter =
      turn.lastConfirmedSentence >= 0 ? turn.lastConfirmedSentence : afterSentence;
    await runtime.recordSpokenExchange({
      threadId,
      requestId: turn.requestId,
      ...(turn.ownerText === undefined ? {} : { ownerText: turn.ownerText }),
      agentText: params.agentText,
      partial: params.partial,
      uncertain,
      ...(params.includeInterruption
        ? {
            interruption: {
              afterSentence: resolvedAfter,
              offset: clampedOffset,
              ...(sentence === undefined ? {} : { sentence }),
            },
          }
        : {}),
    });
    onPersisted?.(turn.requestId);
  };

  return {
    registerOwnerUtterance(text: string, turnId?: string): TrackedTurn {
      seq += 1;
      const stableId = turnId ?? `${callId}-turn-${String(seq)}`;
      const existing = turns.get(stableId);
      if (existing !== undefined) {
        if (existing.ownerText === undefined && text.trim().length > 0) {
          existing.ownerText = text.trim();
        }
        activeTurnId = stableId;
        return existing;
      }
      const turn: TrackedTurn = {
        turnId: stableId,
        requestId: `voice-${stableId}`,
        ownerText: text.trim().length > 0 ? text.trim() : undefined,
        replyParts: [],
        audioBytesByEpoch: new Map(),
        lastConfirmedOffset: 0,
        lastConfirmedSentence: -1,
        hasPlaybackReport: false,
        interrupted: false,
        persisted: false,
      };
      turns.set(stableId, turn);
      activeTurnId = stableId;
      return turn;
    },

    /**
     * The turn went to the Agent (or was ignored): its words reach the Thread through the Agent's
     * own admission, so the ledger never records it as a spoken exchange.
     */
    handOff(turnId: string): void {
      const turn = turns.get(turnId);
      if (turn === undefined) return;
      turn.persisted = true;
      if (activeTurnId === turnId) activeTurnId = undefined;
    },

    /** Alfred answered the turn itself with fixed words, such as a clarifying question. */
    async answerWith(turnId: string, text: string): Promise<void> {
      const turn = turns.get(turnId);
      if (turn === undefined) return;
      turn.replyParts = [text];
      await this.finalizeTurn({ turnId, text, completed: true });
    },

    noteReplyDelta(delta: string, turnId?: string): string {
      const turn = ensureTurn(turnId);
      if (delta.length > 0) turn.replyParts.push(delta);
      return turn.turnId;
    },

    noteAudioChunk(pcmBytes: number, epoch: number, turnId?: string): string {
      const turn = ensureTurn(turnId);
      turn.audioBytesByEpoch.set(epoch, (turn.audioBytesByEpoch.get(epoch) ?? 0) + pcmBytes);
      return turn.turnId;
    },

    handlePlaybackAck(input: {
      turnId?: string;
      requestId?: string;
      heardOffset?: number;
      afterSentence?: number;
      heardText?: string;
      completed?: boolean;
    }): boolean {
      const turn = resolveTurn(input.turnId, input.requestId);
      if (turn === undefined) return false;
      const fullText = currentFullText(turn);
      turn.hasPlaybackReport = true;

      let candidateOffset = input.heardOffset;
      if (
        candidateOffset === undefined &&
        input.heardText !== undefined &&
        input.heardText.length > 0
      ) {
        const idx = fullText.indexOf(input.heardText);
        if (idx >= 0) candidateOffset = idx + input.heardText.length;
        else candidateOffset = Math.min(fullText.length, input.heardText.length);
      }
      if (input.completed === true && fullText.length > 0) {
        candidateOffset = fullText.length;
      }
      if (candidateOffset !== undefined) {
        const clamped = Math.max(0, Math.min(candidateOffset, fullText.length));
        if (clamped > turn.lastConfirmedOffset) {
          turn.lastConfirmedOffset = clamped;
        }
      }
      if (input.afterSentence !== undefined && input.afterSentence > turn.lastConfirmedSentence) {
        turn.lastConfirmedSentence = input.afterSentence;
      }

      // If a turn already completed and later receives an updated interruption ack,
      // persist an interruption marker idempotently via recordInterruption if needed.
      if (turn.persisted && turn.interrupted && runtime.recordInterruption !== undefined) {
        const { afterSentence, sentence, clampedOffset } = computeSentenceForOffset(
          fullText,
          turn.lastConfirmedOffset,
        );
        const resolvedAfter = Math.max(turn.lastConfirmedSentence, afterSentence);
        void runtime
          .recordInterruption({
            threadId,
            interruption: {
              requestId: turn.requestId,
              afterSentence: resolvedAfter,
              offset: clampedOffset,
              uncertain: false,
            },
            ...(sentence === undefined ? {} : { sentence }),
          })
          .catch(() => undefined);
      }
      return true;
    },

    noteInterrupted(turnId?: string): string | undefined {
      const turn = resolveTurn(turnId);
      if (turn === undefined) return undefined;
      turn.interrupted = true;
      return turn.turnId;
    },

    async finalizeTurn(input: {
      turnId?: string;
      text?: string;
      completed: boolean;
    }): Promise<void> {
      const turn = resolveTurn(input.turnId);
      if (turn === undefined) return;
      const accumulated = currentFullText(turn);
      const finalText =
        input.text !== undefined && input.text.length >= accumulated.length
          ? input.text
          : accumulated;

      if (input.completed) {
        // Completed answer is always preserved intact in the Thread even if interrupted during playback.
        await persist(turn, {
          agentText: finalText,
          partial: false,
          includeInterruption: turn.interrupted,
        });
      } else {
        // Aborted spontaneous reply before completion: persist ONLY confirmed heard prefix,
        // or empty/uncertainty marker when playback confirmation was late or missing.
        const heardPrefix = turn.hasPlaybackReport
          ? finalText.slice(0, Math.min(turn.lastConfirmedOffset, finalText.length)).trimEnd()
          : "";
        await persist(turn, {
          agentText: heardPrefix,
          partial: true,
          includeInterruption: true,
        });
      }
      if (activeTurnId === turn.turnId) activeTurnId = undefined;
    },

    async flushPendingOnClose(): Promise<void> {
      for (const turn of turns.values()) {
        if (turn.persisted) continue;
        const text = currentFullText(turn);
        if (turn.ownerText === undefined && text.length === 0) continue;
        await this.finalizeTurn({ turnId: turn.turnId, completed: false });
      }
    },

    snapshotTurn(turnId: string): TrackedTurn | undefined {
      return turns.get(turnId);
    },
  };
}
