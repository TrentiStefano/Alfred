import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { VOICE_SUMMARY_MAX } from "./voice-grounded-delivery.ts";

export const VOICE_SUMMARY_TOOL_NAME = "voice_summary";

interface VoiceSummaryArgs {
  text: string;
  verbatim?: boolean;
}

/** The note an Agent gets with a request the Profile spoke in Voice mode. */
export const SPOKEN_REQUEST_NOTE = `[The Profile said this aloud in Voice mode. Answer as usual, then call \`${VOICE_SUMMARY_TOOL_NAME}\` once with what Voice mode should say: a short summary grounded only in your answer. Set verbatim when the exact words matter, such as amounts, dates or what an action changed.]`;

/**
 * The `voice_summary` Tool (`Risk level: read`): lets an Agent say how its answer to a spoken
 * request should be spoken. It changes nothing; the daemon reads the recorded call from the
 * Thread when it delivers the result, and never treats it as a request or as consent.
 */
export function createVoiceSummaryTool() {
  const voiceSummary = {
    name: VOICE_SUMMARY_TOOL_NAME,
    description: `Say how Voice mode should speak your answer to a spoken request: a short summary grounded only in your answer (at most ${String(VOICE_SUMMARY_MAX)} characters). Set verbatim to true when the wording must be spoken exactly. Use it only for requests marked as spoken in Voice mode. Risk level: read.`,
    parameters: obj({
      text: str({ minLength: 1, maxLength: VOICE_SUMMARY_MAX }),
      verbatim: opt(bool()),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: (args: VoiceSummaryArgs) =>
      Promise.resolve({
        output: [{ type: "text" as const, text: "Voice mode will speak this summary." }],
        details: { voiceSummary: { text: args.text, verbatim: args.verbatim ?? false } },
      }),
  } satisfies ToolRegistration<Schema<VoiceSummaryArgs>> & { risk: RiskLevel };

  return defineExtension({ name: "alfred_voice_summary", tools: [voiceSummary] });
}

/** The spoken rendition recorded in a `voice_summary` result's details, still unvalidated. */
export function voiceSummaryDetailsOf(details: unknown): unknown {
  if (typeof details !== "object" || details === null || !("voiceSummary" in details)) {
    return undefined;
  }
  return details.voiceSummary;
}
