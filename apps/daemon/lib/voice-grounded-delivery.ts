import type { VoiceSpokenLanguage } from "@alfred/protocol";
import { stripControlText } from "./voice-work-router.ts";

/** The longest spoken rendition an Agent may give with `voice_summary`. */
export const VOICE_SUMMARY_MAX = 600;
/** The longest Agent answer Voice mode reads out as it is when the Agent gave no summary. */
export const SPEAKABLE_ANSWER_MAX = 320;

/** How the Agent asked for its answer to be spoken, as its `voice_summary` call recorded it. */
export interface SpokenRendition {
  text: string;
  /** The words must be spoken exactly, or shown exactly when they cannot be. */
  verbatim: boolean;
}

/** Reads a spoken rendition from untrusted data, refusing anything malformed. */
export function spokenRenditionOf(value: unknown): SpokenRendition | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("text" in value) || typeof value.text !== "string") return undefined;
  const text = value.text.trim();
  if (text.length === 0 || text.length > VOICE_SUMMARY_MAX) return undefined;
  if (stripControlText(text) !== text.replace(/\s+/gu, " ")) return undefined;
  const verbatim = "verbatim" in value ? value.verbatim : false;
  if (typeof verbatim !== "boolean") return undefined;
  return { text, verbatim };
}

/** How one admitted spoken request ended, from the Thread. */
export type SpokenWorkOutcome =
  | {
      status: "completed";
      /** The Agent's answer exactly as the Thread shows it. */
      text: string;
      /** What the Agent's `voice_summary` call recorded, unvalidated. */
      rendition?: unknown;
      /** Titles or first lines of Surfaces the Agent rendered for this request. */
      surfaceTakeaway?: string;
    }
  | { status: "failed"; text: string }
  /** The Thread refused the request, so no work ever started. */
  | { status: "rejected"; reason: string };

export interface PlanGroundedDeliveryInput {
  outcome: SpokenWorkOutcome;
  agentName: string;
  language: VoiceSpokenLanguage;
  /** Whether the call's voice provider can speak exact words. */
  canSpeakVerbatim: boolean;
}

/** What Voice mode says and shows for a result. Speech is absent when only exact text is safe. */
export interface GroundedDelivery {
  outcome: "completed" | "failed" | "rejected";
  speech?: { text: string; verbatim: boolean };
  display: string;
}

const PHRASES: Record<
  VoiceSpokenLanguage,
  {
    failed: (agent: string) => string;
    rejected: (agent: string) => string;
    onScreen: (agent: string) => string;
  }
> = {
  en: {
    failed: (agent) => `${agent} could not finish that request.`,
    rejected: (agent) => `I could not pass that request to ${agent}.`,
    onScreen: (agent) => `${agent}'s answer is on screen.`,
  },
  it: {
    failed: (agent) => `${agent} non è riuscito a completare la richiesta.`,
    rejected: (agent) => `Non sono riuscito a passare la richiesta a ${agent}.`,
    onScreen: (agent) => `La risposta di ${agent} è sullo schermo.`,
  },
};

/**
 * Turns an Agent's result into what Voice mode says and shows, grounded only in what the Thread
 * holds. It speaks the Agent's own summary, or its exact required wording, or its short answer as it
 * is; otherwise it shows the exact text and says so. Words that must be exact are never spoken by a
 * provider that cannot speak them exactly. A failed or refused request is never reported as done.
 */
export function planGroundedDelivery(input: PlanGroundedDeliveryInput): GroundedDelivery {
  const phrases = PHRASES[input.language];
  const { outcome } = input;
  if (outcome.status === "rejected") {
    return {
      outcome: "rejected",
      speech: { text: phrases.rejected(input.agentName), verbatim: false },
      display: outcome.reason,
    };
  }
  if (outcome.status === "failed") {
    const failed = phrases.failed(input.agentName);
    return {
      outcome: "failed",
      speech: { text: failed, verbatim: false },
      display: outcome.text.trim().length > 0 ? outcome.text : failed,
    };
  }

  const answer = outcome.text.trim();
  const display = answer.length > 0 ? outcome.text : (outcome.surfaceTakeaway ?? "");
  const rendition = spokenRenditionOf(outcome.rendition);
  if (rendition !== undefined) {
    if (rendition.verbatim && !input.canSpeakVerbatim) {
      return { outcome: "completed", display: rendition.text };
    }
    return { outcome: "completed", speech: rendition, display };
  }

  const speakable = stripControlText(answer);
  if (speakable.length > 0 && speakable.length <= SPEAKABLE_ANSWER_MAX && speakable === answer) {
    return { outcome: "completed", speech: { text: speakable, verbatim: false }, display };
  }
  return {
    outcome: "completed",
    speech: { text: phrases.onScreen(input.agentName), verbatim: false },
    display,
  };
}
