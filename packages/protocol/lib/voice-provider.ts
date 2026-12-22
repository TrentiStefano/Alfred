import { z } from "zod";
import { VoiceLanguageSchema, VoiceSpokenLanguageSchema } from "./voice.ts";

/** Stable identifier for a configured voice provider on the daemon host. */
export const VoiceProviderIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export type VoiceProviderId = z.infer<typeof VoiceProviderIdSchema>;

/** Protocol family implemented by a daemon voice adapter. */
export const VoiceProviderKindSchema = z.enum([
  "openai-realtime",
  "local-pcm",
  "classic-asr-tts",
  "custom",
]);
export type VoiceProviderKind = z.infer<typeof VoiceProviderKindSchema>;

/** Normalized audio frame geometry expected across provider adapters. */
export const VoicePcmFormatSchema = z.strictObject({
  encoding: z.literal("pcm16"),
  sampleRateHz: z.number().int().min(8000).max(48000),
  channels: z.literal(1),
  frameMs: z.number().int().min(5).max(100),
});
export type VoicePcmFormat = z.infer<typeof VoicePcmFormatSchema>;

/** Echo cancellation / suppression parameters negotiated on call start. */
export const VoiceEchoControlPolicySchema = z.strictObject({
  clientAec: z.boolean(),
  suppressionEnabled: z.boolean(),
  duckingWhileSpeaking: z.boolean(),
  bargeInRmsThreshold: z.number().int().min(100).max(20000),
});
export type VoiceEchoControlPolicy = z.infer<typeof VoiceEchoControlPolicySchema>;

/** Full-duplex PCM stream negotiation established by the daemon at call start. */
export const VoiceDuplexNegotiationSchema = z.strictObject({
  inputFormat: VoicePcmFormatSchema,
  outputFormat: VoicePcmFormatSchema,
  jitterBufferMs: z.number().int().min(0).max(400),
  maxInboundQueueFrames: z.number().int().min(1).max(256),
  maxOutboundQueueFrames: z.number().int().min(1).max(256),
  echoControl: VoiceEchoControlPolicySchema,
});
export type VoiceDuplexNegotiation = z.infer<typeof VoiceDuplexNegotiationSchema>;

/** Observable safety-stop triggers that close mic capture and flush buffered audio. */
export const VoiceSafetyStopReasonSchema = z.enum([
  "password_required",
  "locked",
  "backgrounded",
  "route_lost",
  "disconnected",
  "ended",
  "provider_failed",
  "muted",
]);
export type VoiceSafetyStopReason = z.infer<typeof VoiceSafetyStopReasonSchema>;

/** Normalized provider capability flags exposed to the client without vendor leaks. */
export const VoiceProviderCapabilityFlagSchema = z.enum([
  "fullDuplex",
  "bargeIn",
  "partialTranscripts",
  "playbackAlignment",
  "contextRefresh",
  "verbatimDelivery",
]);
export type VoiceProviderCapabilityFlag = z.infer<typeof VoiceProviderCapabilityFlagSchema>;

/** Explanation entry describing whether a normalized capability is supported. */
export const VoiceProviderCapabilityNoteSchema = z.strictObject({
  capability: VoiceProviderCapabilityFlagSchema,
  supported: z.boolean(),
  explanation: z.string().min(1).max(300),
});
export type VoiceProviderCapabilityNote = z.infer<typeof VoiceProviderCapabilityNoteSchema>;

/** Normalized provider capability descriptor. */
export const VoiceProviderCapabilitiesSchema = z.strictObject({
  pcmFormat: VoicePcmFormatSchema,
  fullDuplex: z.boolean(),
  bargeIn: z.boolean(),
  partialTranscripts: z.boolean(),
  playbackAlignment: z.boolean(),
  contextRefresh: z.boolean(),
  verbatimDelivery: z.boolean(),
  languages: z.array(VoiceLanguageSchema).min(1),
  unsupportedNotes: z.array(VoiceProviderCapabilityNoteSchema),
});
export type VoiceProviderCapabilities = z.infer<typeof VoiceProviderCapabilitiesSchema>;

/** Normalized provider error taxonomy returned across endpoints and voice sessions. */
export const VoiceProviderErrorCodeSchema = z.enum([
  "unavailable",
  "unset",
  "protocol_error",
  "unsupported_capability",
  "session_closed",
  "unauthorized",
  "owner_required",
]);
export type VoiceProviderErrorCode = z.infer<typeof VoiceProviderErrorCodeSchema>;

/**
 * Public metadata for one local voice provider.
 * Endpoint URLs, headers, and API secrets remain strictly on the daemon host.
 */
export const VoiceProviderPublicSchema = z.strictObject({
  id: VoiceProviderIdSchema,
  label: z.string().min(1).max(80),
  kind: VoiceProviderKindSchema,
  model: z.string().min(1).max(160).nullable(),
  voice: z.string().min(1).max(80).nullable(),
  configured: z.boolean(),
  available: z.boolean(),
  availabilityReason: z.string().min(1).max(300).nullable(),
  capabilities: VoiceProviderCapabilitiesSchema,
  active: z.boolean(),
  selectedForNextCall: z.boolean(),
  isFallback: z.boolean(),
});
export type VoiceProviderPublic = z.infer<typeof VoiceProviderPublicSchema>;

/** Public host voice engine selection state returned by `/voice/providers`. */
export const VoiceProvidersStateSchema = z.strictObject({
  canManage: z.boolean(),
  selectedProviderId: VoiceProviderIdSchema.nullable(),
  activeSessionProviderId: VoiceProviderIdSchema.nullable(),
  activeSessionCount: z.number().int().nonnegative(),
  selectionAppliesImmediately: z.boolean(),
  previousProviderId: VoiceProviderIdSchema.nullable(),
  fallbackProviderId: VoiceProviderIdSchema.nullable(),
  lastError: z.string().min(1).max(300).nullable(),
  providers: z.array(VoiceProviderPublicSchema),
});
export type VoiceProvidersState = z.infer<typeof VoiceProvidersStateSchema>;

/** `POST /voice/providers/select` request from an Owner. */
export const VoiceProviderSelectRequestSchema = z.strictObject({
  providerId: VoiceProviderIdSchema,
});
export type VoiceProviderSelectRequest = z.infer<typeof VoiceProviderSelectRequestSchema>;

/** `POST /voice/providers/test` request from an Owner to run a short test exchange. */
export const VoiceProviderTestRequestSchema = z.strictObject({
  providerId: VoiceProviderIdSchema.exactOptional(),
  language: VoiceLanguageSchema.exactOptional(),
  prompt: z.string().min(1).max(200).exactOptional(),
});
export type VoiceProviderTestRequest = z.infer<typeof VoiceProviderTestRequestSchema>;

/** Result of an Owner-triggered local voice engine test exchange. */
export const VoiceProviderTestResultSchema = z.strictObject({
  providerId: VoiceProviderIdSchema,
  label: z.string().min(1).max(80),
  ok: z.boolean(),
  language: VoiceSpokenLanguageSchema,
  prompt: z.string().min(1).max(200),
  replyText: z.string().max(1000),
  transcript: z.string().max(1000).nullable(),
  latencyMs: z.number().int().nonnegative(),
  audioBase64: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  fallbackAvailable: z.boolean(),
  fallbackProviderId: VoiceProviderIdSchema.nullable(),
  error: z.string().min(1).max(300).nullable(),
  unsupportedCapabilities: z.array(VoiceProviderCapabilityNoteSchema),
});
export type VoiceProviderTestResult = z.infer<typeof VoiceProviderTestResultSchema>;

/** Client playback acknowledgment tying audio output cleanly to stable turn & epoch identities. */
export const VoicePlaybackAckSchema = z.strictObject({
  type: z.literal("playback_ack"),
  turnId: z.string().min(1).max(200).exactOptional(),
  requestId: z.string().min(1).max(200).exactOptional(),
  playbackEpoch: z.number().int().nonnegative(),
  heardOffset: z.number().int().nonnegative().exactOptional(),
  afterSentence: z.number().int().min(-1).max(100_000).exactOptional(),
  heardText: z.string().max(4000).exactOptional(),
  completed: z.boolean().exactOptional(),
});
export type VoicePlaybackAck = z.infer<typeof VoicePlaybackAckSchema>;

/** Normalized realtime provider session event emitted inside the daemon host. */
export const NormalizedVoiceEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ready"),
    providerId: VoiceProviderIdSchema,
    capabilities: VoiceProviderCapabilitiesSchema,
    negotiation: VoiceDuplexNegotiationSchema.exactOptional(),
    playbackEpoch: z.number().int().nonnegative().exactOptional(),
  }),
  z.strictObject({
    type: z.literal("capabilities"),
    providerId: VoiceProviderIdSchema,
    capabilities: VoiceProviderCapabilitiesSchema,
  }),
  z.strictObject({
    type: z.literal("transcript_partial"),
    text: z.string(),
    language: VoiceSpokenLanguageSchema.exactOptional(),
  }),
  z.strictObject({
    type: z.literal("transcript_final"),
    text: z.string(),
    language: VoiceSpokenLanguageSchema.exactOptional(),
    turnId: z.string().min(1).max(200).exactOptional(),
    /**
     * The provider's own guess at whether the Thread's Agent should handle the turn. Advisory: the
     * daemon routes from the transcript and the Thread, and a hint can never keep work from the Agent.
     */
    routeHint: z.enum(["conversation", "agent"]).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("response_delta"),
    text: z.string(),
    turnId: z.string().min(1).max(200).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("response_done"),
    text: z.string(),
    turnId: z.string().min(1).max(200).exactOptional(),
    completed: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("audio_out"),
    pcm16Base64: z.string().min(1),
    sampleRateHz: z.number().int().min(8000).max(48000),
    text: z.string().exactOptional(),
    /** Exact text Alfred asked for (`speakVerbatim`), not the voice model's own reply. */
    verbatim: z.boolean().exactOptional(),
    turnId: z.string().min(1).max(200).exactOptional(),
    playbackEpoch: z.number().int().nonnegative().exactOptional(),
    sequence: z.number().int().nonnegative().exactOptional(),
  }),
  z.strictObject({
    type: z.literal("flush"),
    playbackEpoch: z.number().int().nonnegative(),
    reason: z.string().min(1).max(200),
    turnId: z.string().min(1).max(200).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("playback_mark"),
    itemId: z.string().min(1).exactOptional(),
    offsetMs: z.number().int().nonnegative(),
    playbackEpoch: z.number().int().nonnegative().exactOptional(),
    turnId: z.string().min(1).max(200).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("interrupted"),
    reason: z.string().min(1).max(200).exactOptional(),
    playbackEpoch: z.number().int().nonnegative().exactOptional(),
    preservedSpeech: z.boolean().exactOptional(),
    turnId: z.string().min(1).max(200).exactOptional(),
  }),
  z.strictObject({
    type: z.literal("safety_stop"),
    reason: VoiceSafetyStopReasonSchema,
    discardedInboundFrames: z.number().int().nonnegative(),
    discardedOutboundFrames: z.number().int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal("error"),
    code: VoiceProviderErrorCodeSchema,
    message: z.string().min(1).max(300),
    retryable: z.boolean(),
    capability: VoiceProviderCapabilityFlagSchema.exactOptional(),
  }),
]);
export type NormalizedVoiceEvent = z.infer<typeof NormalizedVoiceEventSchema>;
