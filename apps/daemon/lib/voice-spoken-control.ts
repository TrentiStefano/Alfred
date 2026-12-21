import type { VoiceSpokenLanguage } from "@alfred/protocol";
import { stripControlText } from "./voice-work-router.ts";

/** A spoken request the Thread's Agent is still working on, oldest first. */
export interface OpenSpokenRequest {
  requestId: string;
  /** The Profile's words as submitted. */
  text: string;
}

/** What a Profile's words do to the call, playback or work already under way. */
export type SpokenControl =
  /** Not a control: route the turn normally. */
  | { kind: "none" }
  /** Stop speaking now; work keeps going. */
  | { kind: "stop_playback" }
  /** End the call; admitted work stays in the Thread. */
  | { kind: "end_call" }
  /** Request cancellation of these open requests. */
  | { kind: "cancel"; requestIds: string[] }
  /** "Cancel that" with nothing being worked on. */
  | { kind: "nothing_to_cancel" }
  /** Replace the open request with one corrected by these words. */
  | { kind: "correct"; requestId: string; correction: string }
  /** Unclear which request the Profile means: ask, change nothing. */
  | { kind: "clarify"; question: string };

export interface SpokenControlInput {
  transcript: string;
  language: VoiceSpokenLanguage;
  open: readonly OpenSpokenRequest[];
  /** Alfred or the voice model was talking when the Profile began this turn. */
  speaking?: boolean;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’']/gu, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/** Whole utterances that only ask Alfred to stop speaking. */
const STOP_PLAYBACK = new Set([
  ...["stop", "stop talking", "stop speaking", "stop it", "quiet", "be quiet", "quiet please"],
  ...["shut up", "silence", "hush", "enough", "that s enough", "ok stop", "okay stop"],
  ...["basta", "zitto", "stai zitto", "zitta", "stai zitta", "silenzio", "smetti di parlare"],
  ...["fermati", "basta cosi", "ok basta"],
]);

/** Whole utterances that end the call. */
const END_CALL = new Set([
  ...["end the call", "end call", "end this call", "hang up", "stop the call", "close the call"],
  ...["chiudi la chiamata", "chiudi chiamata", "termina la chiamata", "riattacca", "chiudi qui"],
]);

/** How a cancellation starts; the words after it may name the request. */
const CANCEL_OPENERS = [
  ["never", "mind"],
  ["forget", "it"],
  ["forget", "that"],
  ["don", "t", "do", "that"],
  ["cancel"],
  ["stop"],
  ["lascia", "perdere"],
  ["lascia", "stare"],
  ["non", "farlo"],
  ["annulla"],
  ["ferma"],
] as const;

/** How a correction starts; the words after it are the correction. */
/** Openers that, on their own while Alfred talks, mean "stop talking". */
const STOP_OPENERS = new Set(["stop", "ferma"]);

/** Words that open a new question rather than a correction of the last request. */
const QUESTION_STARTS = new Set([
  ...["what", "who", "when", "where", "why", "how", "which", "is", "are", "can", "could", "do"],
  ...["does", "will", "would", "should", "che", "chi", "quando", "dove", "perche", "come"],
  ...["quale", "quanto", "quanti", "puoi", "sai"],
]);

const CORRECTION_OPENERS = [
  ["no", "i", "meant"],
  ["i", "meant"],
  ["i", "mean"],
  ["actually"],
  ["make", "it"],
  ["make", "that"],
  ["change", "it", "to"],
  ["no", "intendevo"],
  ["intendevo"],
  ["anzi"],
  ["invece"],
  ["cambia", "in"],
] as const;

/** Words after "cancel" that only point at the open work. */
const POINTERS = new Set([
  ...["that", "it", "this", "the", "task", "request", "one", "please", "job", "work", "my"],
  ...["quello", "quella", "questo", "questa", "la", "il", "lo", "richiesta", "per", "favore"],
]);
const LATEST = new Set(["last", "latest", "newest", "ultima", "ultimo"]);
const ALL = new Set(["all", "everything", "both", "tutto", "tutte", "tutti", "entrambe"]);
/** Too common to tell two requests apart. */
const STOPWORDS = new Set([
  ...["the", "a", "an", "to", "me", "my", "in", "on", "of", "for", "at", "what", "s", "is", "and"],
  ...["il", "la", "lo", "di", "a", "da", "in", "su", "per", "che", "e", "mi", "un", "una"],
]);

const QUESTIONS = {
  cancel: { en: "Which one should I cancel?", it: "Quale devo annullare?" },
  correct: { en: "Which request should I change?", it: "Quale richiesta devo cambiare?" },
} as const;

function startsWith(said: readonly string[], opener: readonly string[]): boolean {
  return opener.every((word, index) => said[index] === word);
}

/** The open requests whose words share a meaningful word with `target`. */
function named(target: readonly string[], open: readonly OpenSpokenRequest[]) {
  const wanted = target.filter((word) => !STOPWORDS.has(word));
  return open.filter((request) => {
    const has = new Set(words(request.text));
    return wanted.some((word) => has.has(word));
  });
}

/** The words of `original` after the opener, keeping their spelling and accents. */
function afterOpener(original: string, openerLength: number): string {
  const pieces = original.split(/\s+/u).filter((piece) => piece.length > 0);
  let consumed = 0;
  let index = 0;
  while (index < pieces.length && consumed < openerLength) {
    consumed += words(pieces[index] ?? "").length;
    index += 1;
  }
  return pieces
    .slice(index)
    .join(" ")
    .replace(/^[\s,.;:!?-]+|[\s.!?]+$/gu, "");
}

/**
 * Tells the Profile's controls apart: stopping playback, cancelling work, correcting what was asked
 * and ending the call. Only the Profile's own words count; control markup is removed first, and an
 * ordinary request that merely starts with "cancel" or "stop" goes to normal routing.
 */
export function classifySpokenControl(input: SpokenControlInput): SpokenControl {
  const text = stripControlText(input.transcript);
  const said = words(text);
  if (said.length === 0) return { kind: "none" };
  const phrase = said.join(" ");
  if (STOP_PLAYBACK.has(phrase)) return { kind: "stop_playback" };
  if (END_CALL.has(phrase)) return { kind: "end_call" };

  const cancelOpener = CANCEL_OPENERS.find((opener) => startsWith(said, opener));
  if (cancelOpener !== undefined) {
    const rest = said.slice(cancelOpener.length);
    const pointing = rest.every((word) => POINTERS.has(word));
    const latest = rest.some((word) => LATEST.has(word));
    const all = rest.some((word) => ALL.has(word));
    const matches = named(
      rest.filter((word) => !POINTERS.has(word) && !LATEST.has(word) && !ALL.has(word)),
      input.open,
    );
    // "Stop the heating" names no open request: it is a new request for the Agent.
    if (!pointing && !latest && !all && matches.length === 0) return { kind: "none" };
    // "Stop that" over Alfred's voice, or with nothing to cancel, stops the talking.
    const stopWord = cancelOpener.length === 1 && STOP_OPENERS.has(cancelOpener[0]);
    if (stopWord && pointing && (input.speaking === true || input.open.length === 0)) {
      return { kind: "stop_playback" };
    }
    if (input.open.length === 0) return { kind: "nothing_to_cancel" };
    if (all) return { kind: "cancel", requestIds: input.open.map((request) => request.requestId) };
    if (latest) {
      const last = input.open.at(-1);
      if (last !== undefined) return { kind: "cancel", requestIds: [last.requestId] };
    }
    const chosen = matches.length > 0 ? matches : input.open;
    const only = chosen.length === 1 ? chosen[0] : undefined;
    if (only === undefined) return { kind: "clarify", question: QUESTIONS.cancel[input.language] };
    return { kind: "cancel", requestIds: [only.requestId] };
  }

  const correctionOpener = CORRECTION_OPENERS.find((opener) => startsWith(said, opener));
  if (correctionOpener !== undefined && said.length > correctionOpener.length) {
    if (input.open.length === 0) return { kind: "none" };
    // "Actually, what time is it?" is a new question, not a change to the last request.
    const first = said[correctionOpener.length] ?? "";
    if (QUESTION_STARTS.has(first) || /\?\s*$/u.test(text)) return { kind: "none" };
    const correction = afterOpener(text, correctionOpener.length);
    const matches = named(words(correction), input.open);
    const chosen = matches.length === 1 ? matches : input.open;
    const only = chosen.length === 1 ? chosen[0] : undefined;
    if (only === undefined) return { kind: "clarify", question: QUESTIONS.correct[input.language] };
    return { kind: "correct", requestId: only.requestId, correction };
  }
  return { kind: "none" };
}
