import { z } from "zod";
import {
  ApprovalDecisionSchema,
  ApprovalDigestSchema,
  ApprovalStatusSchema,
  type ApprovalDecision,
} from "./approval.ts";
import {
  ActionPreferenceChoiceSchema,
  ActionPreferenceSchema,
  RuleChangeSchema,
  ToolRulesSchema,
} from "./permissions.ts";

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
  /** True when the reply came from a partial interrupted spontaneous turn rather than a complete answer. */
  partial: z.boolean().exactOptional(),
  /** True when exact heard position could not be confirmed (late or missing playback ack). */
  uncertain: z.boolean().exactOptional(),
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
  "remember_forbidden",
  "remember_scope_unclear",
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
  speak: z.boolean().exactOptional(),
});
export type VoiceApprovalDecisionRequest = z.infer<typeof VoiceApprovalDecisionRequestSchema>;

/** Response from `POST /voice/approval/decide`. */
export const VoiceApprovalDecisionResponseSchema = z.strictObject({
  accepted: z.boolean(),
  decision: ApprovalDecisionSchema.exactOptional(),
  preference: ActionPreferenceChoiceSchema.exactOptional(),
  savedPreference: ActionPreferenceSchema.exactOptional(),
  approvalId: z.string().min(1),
  status: ApprovalStatusSchema.exactOptional(),
  reason: VoiceApprovalRefusalCodeSchema.exactOptional(),
  message: z.string().min(1),
  clarify: z.boolean().exactOptional(),
  sentences: z.array(VoiceApprovalSentenceSchema).exactOptional(),
});
export type VoiceApprovalDecisionResponse = z.infer<typeof VoiceApprovalDecisionResponseSchema>;

/** Spoken action-rule inspection and management command kind. */
export const VoiceRuleCommandKindSchema = z.enum([
  "list",
  "revoke",
  "use_default",
  "always_ask",
  "grant_unsupported",
]);
export type VoiceRuleCommandKind = z.infer<typeof VoiceRuleCommandKindSchema>;

/** `POST /voice/approval/rules`: inspect, revoke, restore default, or require fresh approval by voice. */
export const VoiceRuleCommandRequestSchema = z.strictObject({
  voiceSessionId: z.string().min(1).max(200),
  transcript: z.string().max(500),
  isFinal: z.boolean(),
  source: VoiceApprovalSourceSchema.default("asr_final"),
  language: VoiceLanguageSchema.default("auto"),
  fallbackLanguage: VoiceSpokenLanguageSchema.exactOptional(),
  muted: z.boolean().exactOptional(),
  speak: z.boolean().exactOptional(),
  preferenceId: z.string().min(1).max(200).exactOptional(),
});
export type VoiceRuleCommandRequest = z.infer<typeof VoiceRuleCommandRequestSchema>;

export const VoiceRuleMatchSchema = z.strictObject({
  kind: z.enum(["action_preference", "standing_approval"]),
  preferenceId: z.string().min(1).exactOptional(),
  tool: z.string().min(1),
  toolLabel: z.string().min(1),
  agentName: z.string().min(1).exactOptional(),
  profile: z.string().min(1),
  mode: z.enum(["remember", "always_ask", "standing_approval"]),
  summary: z.string().min(1),
});
export type VoiceRuleMatch = z.infer<typeof VoiceRuleMatchSchema>;

/** Response from `POST /voice/approval/rules`. */
export const VoiceRuleCommandResponseSchema = z.strictObject({
  handled: z.boolean(),
  ok: z.boolean(),
  status: z.enum(["listed", "applied", "clarify", "not_found", "forbidden", "ignored"]),
  kind: VoiceRuleCommandKindSchema.nullable(),
  language: VoiceSpokenLanguageSchema,
  message: z.string().min(1),
  preferences: z.array(ActionPreferenceSchema).exactOptional(),
  toolRules: z.array(ToolRulesSchema).exactOptional(),
  appliedPreference: ActionPreferenceSchema.exactOptional(),
  ruleChange: RuleChangeSchema.exactOptional(),
  matches: z.array(VoiceRuleMatchSchema).exactOptional(),
  sentences: z.array(VoiceApprovalSentenceSchema).exactOptional(),
});
export type VoiceRuleCommandResponse = z.infer<typeof VoiceRuleCommandResponseSchema>;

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
  | {
      ok: true;
      decision: ApprovalDecision;
      preference?: "remember";
      language: VoiceSpokenLanguage;
    }
  | {
      ok: false;
      reason: "ambiguous_utterance" | "unrelated_affirmation" | "remember_scope_unclear";
    };

export type SpokenRuleCommandParseResult =
  | { kind: "list"; language: VoiceSpokenLanguage }
  | {
      kind: "revoke" | "use_default" | "always_ask" | "grant_unsupported";
      query: string;
      targetProfile?: string;
      language: VoiceSpokenLanguage;
    }
  | null;

const REMEMBER_PATTERN =
  /\b(?:don'?t ask|do not ask|never ask|remember|always|from now on|every time|non chiedere|non chiedermelo|ricorda|ricordalo|ricordala|sempre|da ora in poi|ogni volta)\b/;

const OVERBROAD_SCOPE_PATTERN =
  /\b(?:all tools|all agents|every tool|every agent|everything|anything|everywhere|any target|all targets|other agents|other profiles|all profiles|unattended|triggers?|follow[\s-]?ups?|tutti i tool|tutti gli strumenti|tutti gli agenti|tutti i profili|altri agenti|altri profili|ovunque|qualsiasi|tutto|in automatico|automaticamente)\b/;

const NEGATION_OR_HESITATION_PATTERN =
  /\b(?:don'?t|do not|not|never|non|wait|aspetta|hold on|ferma|maybe|forse|perhaps|or|oppure|instead|invece|but|ma)\b/;

const PROMPT_ECHO_PHRASES = [
  "waiting for your approval",
  "in attesa della tua approvazione",
  "say approve or reject",
  "say approve, approve and remember",
  "say approve approve and remember",
  "di approva o rifiuta",
  "approve or reject",
  "approva o rifiuta",
  "approved and remembered",
  "approvato e ricordato",
  "risk level",
] as const;

const EN_APPROVE_PATTERN =
  /^(?:(?:yes|yeah|ok|okay|please)\s+)?(?:approve(?:\s+(?:it|this|that|action|call|request))?|yes\s+approve(?:\s+(?:it|this|that))?)(?:\s+(?:once|this\s+once|only\s+once|please|now|thanks|thank\s+you))*$/;

const EN_APPROVE_REMEMBER_PATTERN =
  /^(?:(?:yes|yeah|ok|okay|please)\s+)?approve(?:\s+(?:it|this|that|the\s+action|this\s+action|this\s+call|that\s+action))?(?:\s+and)?\s+(?:(?:don'?t|do\s+not|never)\s+ask(?:\s+me)?(?:\s+again)?|remember(?:\s+(?:it|this|that|this\s+action))?|always\s+allow(?:\s+(?:it|this|that|this\s+action))?)(?:\s+(?:for|about|on)\s+(?:this|that|the)(?:\s+(?:action|call|item|target))?)?(?:\s+(?:please|now|thanks|thank\s+you))*$/;

const IT_APPROVE_PATTERN =
  /^(?:(?:si|va bene|ok|okay|certo|per favore)\s+)?(?:approv(?:a|alo|ala|iamo)(?:\s+(?:questo|questa|pure|subito))?)(?:\s+(?:solo\s+questa\s+volta|questa\s+volta|una\s+volta|per\s+favore|ora|adesso|grazie))*$/;

const IT_APPROVE_REMEMBER_PATTERN =
  /^(?:(?:si|va\s+bene|ok|okay|certo|per\s+favore)\s+)?approv(?:a|alo|ala|iamo)(?:\s+(?:questo|questa|questa\s+azione|questo\s+comando|questo\s+tool|pure|subito))?(?:\s+e)?\s+(?:non\s+(?:chiedermelo|chiedere(?:\s+mai)?)(?:\s+piu)?|ricord(?:a|alo|ala|iamo)(?:\s+(?:questo|questa|questa\s+azione))?|per\s+sempre|sempre)(?:\s+per\s+(?:questa\s+azione|questo|questa))?(?:\s+(?:per\s+favore|ora|adesso|grazie))*$/;

const EN_REJECT_PATTERN =
  /^(?:(?:no|nope|please)\s+)?(?:reject|deny|decline)(?:\s+(?:it|this|that|action|call|request))?(?:\s+(?:please|now|thanks|thank\s+you))?$/;

const IT_REJECT_PATTERN =
  /^(?:(?:no|per favore)\s+)?(?:rifiut(?:a|alo|ala|iamo)|neg(?:a|alo|ala|hiamo))(?:\s+(?:questo|questa|pure|subito))?(?:\s+(?:per favore|ora|adesso|grazie))?$/;

const DECISION_WORD_PATTERN =
  /\b(?:approve|approva|approvalo|approvala|approviamo|reject|deny|decline|rifiuta|rifiutalo|rifiutala|rifiutiamo|nega|negalo|negala|neghiamo)\b/;

const REJECT_WORD_PATTERN =
  /\b(?:reject|deny|decline|rifiuta|rifiutalo|rifiutala|rifiutiamo|nega|negalo|negala|neghiamo)\b/;

const UNRELATED_AFFIRMATION_PATTERN =
  /^(?:yes|yeah|yep|ok|okay|sure|si|va bene|certo|esatto|giusto)(?:\s+.*)?$/;

function normalizeSpokenTranscript(transcript: string): string {
  return transcript
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}'\s._-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanQuery(query: string): { query: string; targetProfile?: string } {
  let remaining = query.replace(/^(?:for|about|on|of|per|su|di|the|la|il|lo|l')\s+/i, "").trim();
  let targetProfile: string | undefined;
  const possessive = /^([a-z0-9_-]{2,40})'s\s+(.+)$/i.exec(remaining);
  if (possessive?.[1] !== undefined && possessive[2] !== undefined) {
    targetProfile = possessive[1];
    remaining = possessive[2].trim();
  }
  const trailingProfile = /\b(?:of|for|di|per)\s+profile\s+([a-z0-9_-]{2,40})$/i.exec(remaining);
  if (trailingProfile?.[1] !== undefined) {
    targetProfile = trailingProfile[1];
    remaining = remaining.slice(0, trailingProfile.index).trim();
  }
  remaining = remaining
    .replace(
      /^(?:standing\s+)?(?:rule|rules|preference|preferences|regola|regole)\s+(?:for|per|on|su)\s+/i,
      "",
    )
    .trim();
  return { query: remaining, ...(targetProfile === undefined ? {} : { targetProfile }) };
}

/**
 * Parses a final voice utterance for a single explicit Approval decision (optionally combined
 * with "don't ask again / remember this action") in Italian or English.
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
    if (REJECT_WORD_PATTERN.test(normalized)) {
      return { ok: false, reason: "remember_scope_unclear" };
    }
    if (OVERBROAD_SCOPE_PATTERN.test(normalized)) {
      return { ok: false, reason: "remember_scope_unclear" };
    }
    if (EN_APPROVE_REMEMBER_PATTERN.test(normalized)) {
      return { ok: true, decision: "approve", preference: "remember", language: "en" };
    }
    if (IT_APPROVE_REMEMBER_PATTERN.test(normalized)) {
      return { ok: true, decision: "approve", preference: "remember", language: "it" };
    }
    if (DECISION_WORD_PATTERN.test(normalized)) {
      return { ok: false, reason: "remember_scope_unclear" };
    }
    return { ok: false, reason: "ambiguous_utterance" };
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

const EN_RULE_LIST_PATTERN =
  /^(?:please\s+)?(?:what\s+is\s+allowed|what's\s+allowed|what\s+(?:action\s+)?rules\s+(?:are\s+(?:active|saved|allowed)|do\s+i\s+have)|what\s+(?:actions?\s+)?have\s+i\s+remembered|which\s+(?:actions?|rules)\s+(?:are\s+)?(?:remembered|allowed)|list\s+(?:my\s+)?(?:standing\s+approvals?|action\s+rules?|approval\s+(?:rules?|preferences?)|rules?)|show\s+(?:my\s+)?(?:action\s+rules?|approval\s+(?:rules?|preferences?)|standing\s+approvals?))(?:\s+(?:for\s+this\s+profile|by\s+voice|please))?$/;

const IT_RULE_LIST_PATTERN =
  /^(?:per\s+favore\s+)?(?:cosa\s+e\s+permesso|cos'e\s+permesso|quali\s+regole\s+(?:sono\s+(?:attive|salvate)|ho)|cosa\s+ho\s+ricordato|quali\s+azioni\s+(?:sono\s+ricordate|posso\s+saltare)|elenca\s+(?:le\s+mie\s+|le\s+)?regole(?:\s+d'approvazione|\s+di\s+approvazione)?|mostra\s+(?:le\s+mie\s+|le\s+)?regole(?:\s+d'approvazione|\s+di\s+approvazione)?)(?:\s+(?:a\s+voce|per\s+favore))?$/;

const EXPLICIT_RULE_NOUN =
  /\b(?:rule|rules|preference|preferences|standing|approval|regola|regole|preferenza|preferenze|approvazione)\b/;

/**
 * Parses an idle-voice utterance for rule inspection or management ("what is allowed",
 * "revoke rule ...", "restore default ...", "always ask ...") in Italian or English.
 * Returns `null` for ordinary Agent conversation turns.
 */
export function parseSpokenRuleCommand(transcript: string): SpokenRuleCommandParseResult {
  const normalized = normalizeSpokenTranscript(transcript);
  if (normalized.length === 0) return null;

  if (EN_RULE_LIST_PATTERN.test(normalized)) {
    return { kind: "list", language: "en" };
  }
  if (IT_RULE_LIST_PATTERN.test(normalized)) {
    return { kind: "list", language: "it" };
  }

  const enGrant = /^(?:allow|enable|grant)\s+standing\s+approval(?:\s+for)?\s+(.+)$/.exec(
    normalized,
  );
  if (enGrant?.[1] !== undefined) {
    return {
      kind: "grant_unsupported",
      ...cleanQuery(enGrant[1]),
      language: "en",
    };
  }
  const itGrant =
    /^(?:consenti|abilita|concedi)\s+(?:l')?approvazione\s+permanente(?:\s+per)?\s+(.+)$/.exec(
      normalized,
    );
  if (itGrant?.[1] !== undefined) {
    return {
      kind: "grant_unsupported",
      ...cleanQuery(itGrant[1]),
      language: "it",
    };
  }

  const enStrictRevoke =
    /^(?:please\s+)?(?:revoke|stop\s+remembering)(?:\s+(?:the|my))?(?:\s+standing|\s+action)?(?:\s+rule|\s+rules|\s+preference|\s+preferences)?(?:\s+(?:for|about|on))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (enStrictRevoke !== null) {
    const raw = (enStrictRevoke[1] ?? "").trim();
    return { kind: "revoke", ...cleanQuery(raw), language: "en" };
  }

  const enSoftRevoke =
    /^(?:please\s+)?(?:remove|delete|forget)(?:\s+(?:the|my))?(?:\s+standing|\s+action)?\s+(?:rule|rules|preference|preferences)(?:\s+(?:for|about|on))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (enSoftRevoke !== null && EXPLICIT_RULE_NOUN.test(normalized)) {
    const raw = (enSoftRevoke[1] ?? "").trim();
    return { kind: "revoke", ...cleanQuery(raw), language: "en" };
  }

  const itStrictRevoke =
    /^(?:per\s+favore\s+)?(?:revoca|smetti\s+di\s+ricordare)(?:\s+(?:la|questa|le))?(?:\s+regol[ae]|\s+preferenz[ae])?(?:\s+(?:per|su|di))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (itStrictRevoke !== null) {
    const raw = (itStrictRevoke[1] ?? "").trim();
    return { kind: "revoke", ...cleanQuery(raw), language: "it" };
  }

  const itSoftRevoke =
    /^(?:per\s+favore\s+)?(?:rimuovi|cancella|dimentica)(?:\s+(?:la|questa|le))?\s+(?:regol[ae]|preferenz[ae])(?:\s+(?:per|su|di))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (itSoftRevoke !== null && EXPLICIT_RULE_NOUN.test(normalized)) {
    const raw = (itSoftRevoke[1] ?? "").trim();
    return { kind: "revoke", ...cleanQuery(raw), language: "it" };
  }

  const enDefault =
    /^(?:please\s+)?(?:restore\s+(?:the\s+)?default|use\s+(?:the\s+)?default|reset\s+(?:the\s+)?(?:rule|preference))(?:\s+(?:for|on|to))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (enDefault !== null) {
    const raw = (enDefault[1] ?? "").trim();
    return { kind: "use_default", ...cleanQuery(raw), language: "en" };
  }

  const itDefault =
    /^(?:per\s+favore\s+)?(?:ripristina\s+(?:il\s+|l'impostazione\s+)?predefinit[oa]|usa\s+(?:il\s+|l'impostazione\s+)?predefinit[oa]|reimposta\s+(?:la\s+)?(?:regola|preferenza))(?:\s+(?:per|su))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (itDefault !== null) {
    const raw = (itDefault[1] ?? "").trim();
    return { kind: "use_default", ...cleanQuery(raw), language: "it" };
  }

  const enAlwaysAsk =
    /^(?:please\s+)?(?:always\s+ask|require\s+a\s+fresh\s+decision|ask\s+(?:me\s+)?every\s+time|never\s+skip\s+asking)(?:\s+(?:for|on|when))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (enAlwaysAsk !== null) {
    const raw = (enAlwaysAsk[1] ?? "").trim();
    return { kind: "always_ask", ...cleanQuery(raw), language: "en" };
  }

  const itAlwaysAsk =
    /^(?:per\s+favore\s+)?(?:chiedi\s+sempre|richiedi\s+(?:sempre\s+)?(?:conferma|una\s+nuova\s+decisione)|chiedi\s+ogni\s+volta)(?:\s+(?:per|su|quando))?(?:\s+(.*))?$/.exec(
      normalized,
    );
  if (itAlwaysAsk !== null) {
    const raw = (itAlwaysAsk[1] ?? "").trim();
    return { kind: "always_ask", ...cleanQuery(raw), language: "it" };
  }

  return null;
}
