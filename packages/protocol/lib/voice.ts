import { z } from "zod";

/**
 * Where the Profile stopped listening to a spoken reply: they interrupted Alfred after the last
 * sentence of reply `requestId` that played to the end. The Thread keeps the Agent's full reply and
 * shows an Interrupted marker at `offset`.
 */
export const InterruptionSchema = z.strictObject({
  /** The request id of the Profile's turn the reply answers. */
  requestId: z.string().min(1),
  /** Index of the last spoken sentence that finished playing; -1 when none did. */
  afterSentence: z.number().int().min(-1),
  /**
   * Where the marker goes: a character offset into the reply, which is the texts of the Agent
   * messages answering the turn, each trimmed, joined with a blank line.
   */
  offset: z.number().int().nonnegative(),
});
export type Interruption = z.infer<typeof InterruptionSchema>;

/** `POST /voice/interrupt`: the Profile interrupted the spoken reply to `requestId`. */
export const VoiceInterruptRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  afterSentence: z.number().int().min(-1).max(100_000),
});
export type VoiceInterruptRequest = z.infer<typeof VoiceInterruptRequestSchema>;
