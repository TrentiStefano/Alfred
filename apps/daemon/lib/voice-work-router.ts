import type { VoiceSpokenLanguage } from "@alfred/protocol";

/** Where one final spoken Profile turn goes. */
export type SpokenRoute =
  /** The realtime voice model answers: a greeting, thanks or a conversational acknowledgment. */
  | { route: "conversation" }
  /** The Thread's Agent gets `text` as a new request. */
  | { route: "agent"; text: string }
  /** Too vague to act on: Alfred asks `question` and nothing is submitted. */
  | { route: "clarify"; question: string }
  /** Nothing to act on: empty once control text is removed, or an echo of Alfred's own speech. */
  | { route: "ignore"; reason: "empty" | "echo" };

/** What the Thread says about the moment the Profile spoke. */
export interface SpokenRouteContext {
  /** The Agent's latest reply ends with a question, so a short "yes" or "no" answers the Agent. */
  agentAskedQuestion: boolean;
  /** Texts Alfred spoke or showed recently in this call: hearing one again is echo, not a request. */
  recentlySpoken: readonly string[];
  /** The Agent's name, so "Hi Shopping" still counts as a greeting. */
  agentName?: string;
}

export interface SpokenRouteInput {
  transcript: string;
  language: VoiceSpokenLanguage;
  /**
   * The voice provider's own guess. Advisory: it can send a turn to the Agent, never keep real
   * work away from it.
   */
  hint?: "conversation" | "agent";
  context: SpokenRouteContext;
}

/** A whole `<tag>…</tag>` element: its content is control text too. */
const CONTROL_ELEMENT = /<([a-z][\w:-]*)(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/giu;

/**
 * Markup a model or a Connector might use to steer speech or routing: `<tags>`, `[[tags]]`,
 * `{{tags}}` and `<|tokens|>`. Routing never reads it and it is never spoken.
 */
const CONTROL_TEXT =
  /<\|[^|]*\|>|<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>|\[\[[^\]]*\]\]|\{\{[^}]*\}\}/giu;

/** Removes control markup from a streamed piece of text, keeping its spacing. */
export function removeControlText(text: string): string {
  return text.replace(CONTROL_ELEMENT, "").replace(CONTROL_TEXT, "");
}

/** The longest stretch a streamed reply is held back while it might still be control markup. */
const MAX_HELD_CHARS = 400;

/** Where trailing text could still turn out to be control markup, or the text's length. */
function heldFrom(text: string): number {
  let from = text.length;
  const hold = (index: number) => {
    if (index >= 0 && index < from) from = index;
  };
  // A '<' that may still open a tag or a <|token|>.
  const lastAngle = text.lastIndexOf("<");
  if (lastAngle >= 0 && !text.slice(lastAngle).includes(">")) {
    const next = text.charAt(lastAngle + 1);
    if (next === "" || next === "/" || next === "|" || /\p{L}/u.test(next)) hold(lastAngle);
  }
  // An opening <tag> whose element may still close, taking its content with it.
  for (const open of text.matchAll(/<([a-z][\w:-]*)(?:\s[^<>]*)?>/giu)) {
    const name = open[1] ?? "";
    const rest = text.slice(open.index + open[0].length);
    if (!new RegExp(`</${name}\\s*>`, "iu").test(rest)) hold(open.index);
  }
  for (const [opener, closer] of [
    ["[[", "]]"],
    ["{{", "}}"],
  ] as const) {
    const at = text.lastIndexOf(opener);
    if (at >= 0 && !text.slice(at).includes(closer)) hold(at);
  }
  if (text.endsWith("[") || text.endsWith("{")) hold(text.length - 1);
  return from;
}

/** Unclosed control markup left at the very end of a reply. */
const UNCLOSED_CONTROL_TAIL = /(?:<\|[^|]*|<\/?[a-z][\w:-]*(?:\s[^<>]*)?|\[\[[^\]]*|\{\{[^}]*)$/iu;

/**
 * Removes control markup from a reply that arrives in pieces: text that may still become a tag is
 * held back until it is complete, so a tag split across pieces never reaches a caption.
 */
export function createControlTextFilter() {
  let held = "";
  return {
    /** Adds the next piece and returns what is safe to show now. */
    push(piece: string): string {
      held += piece;
      let cut = heldFrom(held);
      if (held.length - cut > MAX_HELD_CHARS) cut = held.length;
      const ready = held.slice(0, cut);
      held = held.slice(cut);
      return removeControlText(ready);
    },
    /** The reply ended: returns the rest, without any markup left unclosed. */
    end(): string {
      const rest = removeControlText(held).replace(UNCLOSED_CONTROL_TAIL, "");
      held = "";
      return rest;
    },
  };
}

/** Removes control markup and squeezes whitespace, keeping what a person would say. */
export function stripControlText(text: string): string {
  return text.replace(CONTROL_ELEMENT, " ").replace(CONTROL_TEXT, " ").replace(/\s+/gu, " ").trim();
}

/** Lowercase, accent-free words of a transcript. */
export function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[’']/gu, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/** Words that alone make a greeting, thanks, farewell or acknowledgment, in English and Italian. */
const SMALL_TALK = new Set([
  ...["hi", "hello", "hey", "hiya", "morning", "evening", "afternoon", "good", "night"],
  ...["thanks", "thank", "you", "cheers", "great", "nice", "cool", "awesome", "perfect"],
  ...["ok", "okay", "sure", "alright", "right", "fine", "got", "it", "understood", "yes", "yeah"],
  ...["yep", "no", "nope", "bye", "goodbye", "later", "see", "how", "are", "doing", "there"],
  ...["ciao", "salve", "buongiorno", "buonasera", "buonanotte", "grazie", "mille", "tante"],
  ...["perfetto", "bene", "va", "si", "certo", "capito", "daccordo", "d", "accordo", "ottimo"],
  ...["arrivederci", "presto", "a", "dopo", "come", "stai", "tutto", "ok", "benissimo", "e", "tu"],
]);

/** Answers a question the Agent asked: they belong to the Agent's work, not to small talk. */
const ANSWERS = new Set(["yes", "yeah", "yep", "no", "nope", "sure", "ok", "okay", "si", "certo"]);

/** Words that only point at something without naming it. */
const VAGUE = new Set([
  ...["do", "it", "that", "this", "one", "thing", "the", "stuff", "same", "again", "please"],
  ...["fallo", "fai", "quello", "quella", "questo", "questa", "cosa", "la", "lo", "il", "di"],
  ...["nuovo", "ancora", "per", "favore", "uh", "um", "hmm", "eh", "ehm", "so", "and", "e"],
]);

const CLARIFY_QUESTION: Record<VoiceSpokenLanguage, string> = {
  en: "Sorry, what would you like me to do?",
  it: "Scusa, cosa vuoi che faccia?",
};

function normalizedForEcho(text: string): string {
  return words(text).join(" ");
}

function isEcho(text: string, recentlySpoken: readonly string[]): boolean {
  const heard = normalizedForEcho(text);
  if (heard.split(" ").length < 3) return false;
  return recentlySpoken.some((spoken) => normalizedForEcho(spoken).includes(heard));
}

/**
 * Decides from the Profile's transcript and the Thread's context alone whether the realtime voice
 * model may answer, the Thread's Agent must do the work, or Alfred should ask. Anything that is not
 * plainly small talk goes to the Agent, so the voice model never answers facts, personal data or
 * actions.
 */
export function routeSpokenTurn(input: SpokenRouteInput): SpokenRoute {
  const text = stripControlText(input.transcript);
  const said = words(text);
  if (said.length === 0) return { route: "ignore", reason: "empty" };
  if (isEcho(text, input.context.recentlySpoken)) return { route: "ignore", reason: "echo" };

  const agentName = new Set(["alfred", ...words(input.context.agentName ?? "")]);
  const meaningful = said.filter((word) => !agentName.has(word));
  const smallTalk = meaningful.every((word) => SMALL_TALK.has(word));
  if (smallTalk) {
    const answersAgent =
      input.context.agentAskedQuestion && meaningful.some((word) => ANSWERS.has(word));
    if (answersAgent || input.hint === "agent") return { route: "agent", text };
    return { route: "conversation" };
  }
  if (meaningful.every((word) => VAGUE.has(word))) {
    return { route: "clarify", question: CLARIFY_QUESTION[input.language] };
  }
  return { route: "agent", text };
}
