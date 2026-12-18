import { z } from "zod";
import {
  ApprovalDecisionSchema,
  ApprovalDigestSchema,
  ApprovalStatusSchema,
  type ApprovalDecision,
} from "./approval.ts";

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

/** Voice input language preference. */
export const VoiceLanguageSchema = z.enum(["auto", "en", "it"]);
export type VoiceLanguage = z.infer<typeof VoiceLanguageSchema>;

/** Resolved spoken language for readback and approval decision parsing. */
export const VoiceSpokenLanguageSchema = z.enum(["en", "it"]);
export type VoiceSpokenLanguage = z.infer<typeof VoiceSpokenLanguageSchema>;

/** Outcome of opening or inspecting a spoken Approval decision window. */
export const VoiceApprovalWindowStatusSchema = z.enum([
  "eligible",
  "password_required",
  "owner_only",
  "voice_disabled",
  "multiple_pending",
  "muted",
  "unavailable",
]);
export type VoiceApprovalWindowStatus = z.infer<typeof VoiceApprovalWindowStatusSchema>;

/** Source classification for an utterance submitted to the spoken approval decision endpoint. */
export const VoiceApprovalSourceSchema = z.enum([
  "asr_final",
  "asr_partial",
  "ambient_playback",
  "agent_reply",
  "unknown",
]);
export type VoiceApprovalSource = z.infer<typeof VoiceApprovalSourceSchema>;

/** Why a spoken Approval decision or prompt was refused without altering the pending Approval. */
export const VoiceApprovalRefusalCodeSchema = z.enum([
  "partial_transcript",
  "untrusted_source",
  "ambiguous_utterance",
  "unrelated_affirmation",
  "remember_not_supported",
  "playback_active",
  "muted",
  "password_required",
  "owner_only",
  "voice_disabled",
  "multiple_pending",
  "window_expired",
  "window_unavailable",
  "window_consumed",
  "approval_unavailable",
  "approval_mismatch",
]);
export type VoiceApprovalRefusalCode = z.infer<typeof VoiceApprovalRefusalCodeSchema>;

/** One synthesized or caption-only sentence in a spoken Approval readback prompt. */
export const VoiceApprovalSentenceSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  text: z.string().min(1),
  language: VoiceSpokenLanguageSchema,
  durationMs: z.number().int().nonnegative(),
  audio: z.string().nullable(),
});
export type VoiceApprovalSentence = z.infer<typeof VoiceApprovalSentenceSchema>;

/** `POST /voice/approval/prompt`: request readback and a short decision window for one pending Approval. */
export const VoiceApprovalPromptRequestSchema = z.strictObject({
  voiceSessionId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  approvalId: z.string().min(1).max(200),
  digest: ApprovalDigestSchema,
  language: VoiceLanguageSchema.default("auto"),
  fallbackLanguage: VoiceSpokenLanguageSchema.exactOptional(),
  muted: z.boolean().exactOptional(),
  speak: z.boolean().exactOptional(),
});
export type VoiceApprovalPromptRequest = z.infer<typeof VoiceApprovalPromptRequestSchema>;

/** Response from `POST /voice/approval/prompt`. */
export const VoiceApprovalPromptResponseSchema = z.strictObject({
  eligible: z.boolean(),
  status: VoiceApprovalWindowStatusSchema,
  captureAllowed: z.boolean(),
  voiceSessionId: z.string().min(1),
  windowId: z.string().min(1).exactOptional(),
  approvalId: z.string().min(1),
  threadId: z.string().min(1),
  digest: ApprovalDigestSchema,
  language: VoiceSpokenLanguageSchema,
  promptText: z.string().min(1),
  expiresAt: z.iso.datetime().exactOptional(),
  sentences: z.array(VoiceApprovalSentenceSchema).exactOptional(),
  message: z.string().min(1).exactOptional(),
});
export type VoiceApprovalPromptResponse = z.infer<typeof VoiceApprovalPromptResponseSchema>;

/** `POST /voice/approval/decide`: submit one final spoken utterance for an open decision window. */
export const VoiceApprovalDecisionRequestSchema = z.strictObject({
  voiceSessionId: z.string().min(1).max(200),
  windowId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  approvalId: z.string().min(1).max(200),
  digest: ApprovalDigestSchema,
  transcript: z.string().max(500),
  isFinal: z.boolean(),
  source: VoiceApprovalSourceSchema.default("asr_final"),
  language: VoiceLanguageSchema.exactOptional(),
});
export type VoiceApprovalDecisionRequest = z.infer<typeof VoiceApprovalDecisionRequestSchema>;

/** Response from `POST /voice/approval/decide`. */
export const VoiceApprovalDecisionResponseSchema = z.strictObject({
  accepted: z.boolean(),
  decision: ApprovalDecisionSchema.exactOptional(),
  approvalId: z.string().min(1),
  status: ApprovalStatusSchema.exactOptional(),
  reason: VoiceApprovalRefusalCodeSchema.exactOptional(),
  message: z.string().min(1),
  clarify: z.boolean().exactOptional(),
});
export type VoiceApprovalDecisionResponse = z.infer<typeof VoiceApprovalDecisionResponseSchema>;

/** `POST /voice/approval/state`: synchronize playback, mute, or cancellation for an active voice session. */
export const VoiceApprovalStateRequestSchema = z.strictObject({
  voiceSessionId: z.string().min(1).max(200),
  windowId: z.string().min(1).max(200).exactOptional(),
  muted: z.boolean().exactOptional(),
  playbackActive: z.boolean().exactOptional(),
  cancelled: z.boolean().exactOptional(),
});
export type VoiceApprovalStateRequest = z.infer<typeof VoiceApprovalStateRequestSchema>;

/** `POST /voice/approval/policy` (Owner only): allow or disallow spoken decisions for one Tool. */
export const VoiceApprovalPolicyRequestSchema = z.strictObject({
  tool: z.string().min(1).max(128),
  voiceAllowed: z.boolean(),
});
export type VoiceApprovalPolicyRequest = z.infer<typeof VoiceApprovalPolicyRequestSchema>;

export const VoiceApprovalPolicyEntrySchema = z.strictObject({
  tool: z.string().min(1).max(128),
  voiceAllowed: z.boolean(),
});
export type VoiceApprovalPolicyEntry = z.infer<typeof VoiceApprovalPolicyEntrySchema>;

export const VoiceApprovalPolicyListSchema = z.strictObject({
  policies: z.array(VoiceApprovalPolicyEntrySchema),
});
export type VoiceApprovalPolicyList = z.infer<typeof VoiceApprovalPolicyListSchema>;

export type SpokenDecisionParseResult =
  | { ok: true; decision: ApprovalDecision; language: VoiceSpokenLanguage }
  | {
      ok: false;
      reason: "ambiguous_utterance" | "unrelated_affirmation" | "remember_not_supported";
    };

const REMEMBER_PATTERN =
  /\b(?:don'?t ask|do not ask|never ask|remember|always|from now on|every time|non chiedere|non chiedermelo|ricorda|sempre|da ora in poi|ogni volta)\b/;

const NEGATION_OR_HESITATION_PATTERN =
  /\b(?:don'?t|do not|not|never|non|wait|aspetta|hold on|ferma|maybe|forse|perhaps|or|oppure|instead|invece|but|ma)\b/;

const PROMPT_ECHO_PHRASES = [
  "waiting for your approval",
  "in attesa della tua approvazione",
  "say approve or reject",
  "di approva o rifiuta",
  "approve or reject",
  "approva o rifiuta",
  "risk level",
] as const;

const EN_APPROVE_PATTERN =
  /^(?:(?:yes|yeah|ok|okay|please)\s+)?(?:approve(?:\s+(?:it|this|that|action|call|request))?|yes\s+approve(?:\s+(?:it|this|that))?)(?:\s+(?:please|now|thanks|thank\s+you))?$/;

const IT_APPROVE_PATTERN =
  /^(?:(?:si|va bene|ok|okay|certo|per favore)\s+)?(?:approv(?:a|alo|ala|iamo)(?:\s+(?:questo|questa|pure|subito))?)(?:\s+(?:per favore|ora|adesso|grazie))?$/;

const EN_REJECT_PATTERN =
  /^(?:(?:no|nope|please)\s+)?(?:reject|deny|decline)(?:\s+(?:it|this|that|action|call|request))?(?:\s+(?:please|now|thanks|thank\s+you))?$/;

const IT_REJECT_PATTERN =
  /^(?:(?:no|per favore)\s+)?(?:rifiut(?:a|alo|ala|iamo)|neg(?:a|alo|ala|hiamo))(?:\s+(?:questo|questa|pure|subito))?(?:\s+(?:per favore|ora|adesso|grazie))?$/;

const DECISION_WORD_PATTERN =
  /\b(?:approve|approva|approvalo|approvala|approviamo|reject|deny|decline|rifiuta|rifiutalo|rifiutala|rifiutiamo|nega|negalo|negala|neghiamo)\b/;

const UNRELATED_AFFIRMATION_PATTERN =
  /^(?:yes|yeah|yep|ok|okay|sure|si|va bene|certo|esatto|giusto)(?:\s+.*)?$/;

function normalizeSpokenTranscript(transcript: string): string {
  return transcript
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Parses a final voice utterance for a single explicit Approval decision in Italian or English.
 * Refuses unrelated affirmations ("yes", "sì"), questions, prompt echoes, contradictions, and
 * combined remember/standing-rule requests (#223).
 */
export function parseSpokenApprovalDecision(transcript: string): SpokenDecisionParseResult {
  if (transcript.includes("?")) {
    return { ok: false, reason: "ambiguous_utterance" };
  }
  const normalized = normalizeSpokenTranscript(transcript);
  if (normalized.length === 0) {
    return { ok: false, reason: "ambiguous_utterance" };
  }
  if (PROMPT_ECHO_PHRASES.some((phrase) => normalized.includes(phrase))) {
    return { ok: false, reason: "ambiguous_utterance" };
  }
  if (REMEMBER_PATTERN.test(normalized)) {
    return { ok: false, reason: "remember_not_supported" };
  }
  if (NEGATION_OR_HESITATION_PATTERN.test(normalized)) {
    return { ok: false, reason: "ambiguous_utterance" };
  }
  if (EN_APPROVE_PATTERN.test(normalized)) {
    return { ok: true, decision: "approve", language: "en" };
  }
  if (IT_APPROVE_PATTERN.test(normalized)) {
    return { ok: true, decision: "approve", language: "it" };
  }
  if (EN_REJECT_PATTERN.test(normalized)) {
    return { ok: true, decision: "reject", language: "en" };
  }
  if (IT_REJECT_PATTERN.test(normalized)) {
    return { ok: true, decision: "reject", language: "it" };
  }
  if (DECISION_WORD_PATTERN.test(normalized)) {
    return { ok: false, reason: "ambiguous_utterance" };
  }
  if (UNRELATED_AFFIRMATION_PATTERN.test(normalized)) {
    return { ok: false, reason: "unrelated_affirmation" };
  }
  return { ok: false, reason: "ambiguous_utterance" };
}
