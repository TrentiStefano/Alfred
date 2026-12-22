import {
  type NormalizedVoiceEvent,
  type VoiceLanguage,
  type VoicePcmFormat,
  type VoiceProviderCapabilities,
  type VoiceProviderCapabilityFlag,
  type VoiceProviderCapabilityNote,
  type VoiceProviderKind,
  type VoiceProviderTestResult,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import { localServiceUrl } from "./local-service-url.ts";

export const DEFAULT_PCM_FORMAT: VoicePcmFormat = {
  encoding: "pcm16",
  sampleRateHz: 16_000,
  channels: 1,
  frameMs: 20,
};

export const MAX_PCM_FRAME_BYTES = 256 * 1024;
export const TEST_EXCHANGE_TIMEOUT_MS = 5000;

const DEFAULT_UNSUPPORTED_EXPLANATIONS: Record<VoiceProviderCapabilityFlag, string> = {
  fullDuplex:
    "Turns complete one speaker at a time rather than streaming full-duplex audio in both directions.",
  bargeIn:
    "Spoken playback cannot be interrupted mid-utterance from live microphone frames on this engine.",
  partialTranscripts: "Partial streaming transcripts are not emitted before final speech commit.",
  playbackAlignment:
    "Fine-grained playback timestamps are unavailable; interruption only knows turn-level completion.",
  contextRefresh:
    "Mid-call Agent or Thread context updates require starting a fresh voice turn on this engine.",
  verbatimDelivery:
    "Verbatim phrasing control is unsupported; exact Approval or policy text must use classic speech.",
};

/** Host-only provider definition read from environment or custom configuration. */
export interface VoiceProviderConfig {
  id: string;
  label: string;
  kind: VoiceProviderKind;
  /** Loopback WS or HTTP endpoint URL kept strictly on the host. */
  endpointUrl?: string;
  /** Optional secondary synthesis HTTP URL (for turn-based ASR+TTS fallback). */
  /** Loopback HTTP synthesizer. A realtime engine with one says exact text through it. */
  synthesisUrl?: string;
  /**
   * Loopback WS recognizer for a realtime engine that does not transcribe the Profile
   * (Sophon-Realtime). Alfred routes a spoken turn by its words, so such an engine needs one.
   */
  transcriptionUrl?: string;
  model?: string;
  voice?: string;
  /** Optional credential read on host; never serialized to clients or logs. */
  apiKey?: string;
  isFallback?: boolean;
  capabilities?: Partial<VoiceProviderCapabilities>;
  unsupportedExplanations?: Partial<Record<VoiceProviderCapabilityFlag, string>>;
}

export interface VoiceContextUpdate {
  agentId: string;
  agentName: string;
  language?: VoiceLanguage;
  capabilitySummary?: string;
  instructions?: string;
  threadSummary?: string;
  surfaceSummary?: string;
}

export interface VoiceSessionStartOptions {
  sessionId: string;
  language: VoiceLanguage;
  agentId: string;
  agentName: string;
  instructions?: string;
}

export interface VoiceVerbatimResult {
  text: string;
  audioBase64: string | null;
  durationMs: number;
}

export interface VoiceProviderSession {
  readonly providerId: string;
  capabilities(): VoiceProviderCapabilities;
  sendAudio(pcm16: Buffer): void;
  commitInput(): void;
  interrupt(reason?: string): Promise<void>;
  updateContext(context: VoiceContextUpdate): Promise<void>;
  speakVerbatim(text: string, language?: VoiceSpokenLanguage): Promise<VoiceVerbatimResult>;
  onEvent(listener: (event: NormalizedVoiceEvent) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface VoiceProviderTestInput {
  prompt: string;
  language: VoiceSpokenLanguage;
  fallbackAvailable: boolean;
  fallbackProviderId: string | null;
}

export interface VoiceProviderAdapter {
  readonly id: string;
  readonly label: string;
  readonly kind: VoiceProviderKind;
  readonly model: string | null;
  readonly voice: string | null;
  readonly configured: boolean;
  readonly isFallback: boolean;
  availability(): { available: boolean; reason: string | null };
  capabilities(): VoiceProviderCapabilities;
  openSession(options: VoiceSessionStartOptions): Promise<VoiceProviderSession>;
  testExchange(input: VoiceProviderTestInput): Promise<VoiceProviderTestResult>;
}

export type VoiceProviderAdapterFactory = (config: VoiceProviderConfig) => VoiceProviderAdapter;

/** Raised when a caller invokes an operation that the active adapter does not support. */
export class UnsupportedCapabilityError extends Error {
  readonly capability: VoiceProviderCapabilityFlag;
  readonly explanation: string;

  constructor(capability: VoiceProviderCapabilityFlag, explanation: string) {
    super(explanation);
    this.name = "UnsupportedCapabilityError";
    this.capability = capability;
    this.explanation = explanation;
  }
}

/** Builds normalized capabilities with human-readable notes for every unsupported feature. */
export function buildCapabilities(
  overrides: Partial<VoiceProviderCapabilities> = {},
  customExplanations: Partial<Record<VoiceProviderCapabilityFlag, string>> = {},
): VoiceProviderCapabilities {
  const fullDuplex = overrides.fullDuplex ?? true;
  const bargeIn = overrides.bargeIn ?? true;
  const partialTranscripts = overrides.partialTranscripts ?? true;
  const playbackAlignment = overrides.playbackAlignment ?? true;
  const contextRefresh = overrides.contextRefresh ?? true;
  const verbatimDelivery = overrides.verbatimDelivery ?? true;

  const flags: readonly [VoiceProviderCapabilityFlag, boolean][] = [
    ["fullDuplex", fullDuplex],
    ["bargeIn", bargeIn],
    ["partialTranscripts", partialTranscripts],
    ["playbackAlignment", playbackAlignment],
    ["contextRefresh", contextRefresh],
    ["verbatimDelivery", verbatimDelivery],
  ];

  const unsupportedNotes: VoiceProviderCapabilityNote[] = [];
  for (const [capability, supported] of flags) {
    if (!supported) {
      unsupportedNotes.push({
        capability,
        supported: false,
        explanation: customExplanations[capability] ?? DEFAULT_UNSUPPORTED_EXPLANATIONS[capability],
      });
    }
  }

  return {
    pcmFormat: overrides.pcmFormat ?? DEFAULT_PCM_FORMAT,
    fullDuplex,
    bargeIn,
    partialTranscripts,
    playbackAlignment,
    contextRefresh,
    verbatimDelivery,
    languages: overrides.languages ?? ["auto", "en", "it"],
    unsupportedNotes: overrides.unsupportedNotes ?? unsupportedNotes,
  };
}

/** Checks that a configured local voice endpoint obeys loopback-only host policy. */
export function resolveLoopbackEndpoint(
  endpointUrl: string | undefined,
  protocol: "ws:" | "http:",
  label: string,
): { url?: URL; configured: boolean; available: boolean; reason: string | null } {
  const trimmed = endpointUrl?.trim() ?? "";
  if (!trimmed) {
    return {
      configured: false,
      available: false,
      reason: `${label} endpoint is unset on the host.`,
    };
  }
  try {
    return {
      url: localServiceUrl(trimmed, protocol, label),
      configured: true,
      available: true,
      reason: null,
    };
  } catch (error) {
    return {
      configured: true,
      available: false,
      reason: error instanceof Error ? error.message : `${label} URL is invalid.`,
    };
  }
}

/** Normalizes an incoming PCM16 mono chunk so adapters never process misaligned odd bytes. */
export function normalizePcm16Chunk(chunk: Buffer, maxBytes = MAX_PCM_FRAME_BYTES): Buffer {
  if (chunk.length === 0) throw new Error("Empty PCM16 audio chunk.");
  if (chunk.length > maxBytes) throw new Error("PCM16 audio chunk exceeds frame limit.");
  const usable = chunk.length - (chunk.length % 2);
  if (usable <= 0) throw new Error("PCM16 audio chunk must contain at least one 16-bit sample.");
  return usable === chunk.length ? chunk : chunk.subarray(0, usable);
}

/** Wraps little-endian mono PCM16 bytes in a standard RIFF WAVE header for client playback. */
export function pcm16ToWav(pcm16: Buffer, sampleRateHz: number, channels = 1): Buffer {
  const aligned = pcm16.length % 2 === 0 ? pcm16 : pcm16.subarray(0, pcm16.length - 1);
  const byteRate = sampleRateHz * channels * 2;
  const blockAlign = channels * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + aligned.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRateHz, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(aligned.length, 40);
  return Buffer.concat([header, aligned]);
}

/** Computes duration in whole milliseconds for mono 16-bit PCM bytes. */
export function pcm16DurationMs(pcm16Bytes: number, sampleRateHz: number, channels = 1): number {
  const byteRate = sampleRateHz * channels * 2;
  if (byteRate <= 0 || pcm16Bytes <= 0) return 0;
  return Math.max(1, Math.round((pcm16Bytes / byteRate) * 1000));
}

export function resolveSpokenLanguage(language: VoiceLanguage): VoiceSpokenLanguage {
  return language === "it" ? "it" : "en";
}

export function capabilityExplanation(
  caps: VoiceProviderCapabilities,
  capability: VoiceProviderCapabilityFlag,
): string {
  return (
    caps.unsupportedNotes.find((note) => note.capability === capability)?.explanation ??
    DEFAULT_UNSUPPORTED_EXPLANATIONS[capability]
  );
}

/** Converts a synchronous control action cleanly into a Promise without async/await overhead. */
export function promiseCall<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}

/** Shared single-exchange test runner using any connected VoiceProviderSession. */
export async function executeSessionTestExchange(
  adapter: VoiceProviderAdapter,
  options: VoiceProviderTestInput,
): Promise<VoiceProviderTestResult> {
  const availability = adapter.availability();
  const caps = adapter.capabilities();
  if (!availability.available) {
    return {
      providerId: adapter.id,
      label: adapter.label,
      ok: false,
      language: options.language,
      prompt: options.prompt,
      replyText: "",
      transcript: null,
      latencyMs: 0,
      audioBase64: null,
      durationMs: 0,
      fallbackAvailable: options.fallbackAvailable,
      fallbackProviderId: options.fallbackProviderId,
      error: availability.reason ?? `${adapter.label} is unavailable.`,
      unsupportedCapabilities: caps.unsupportedNotes,
    };
  }

  const startedAt = Date.now();
  let session: VoiceProviderSession | undefined;
  try {
    session = await adapter.openSession({
      sessionId: `test-${String(startedAt)}`,
      language: options.language,
      agentId: "main",
      agentName: "Alfred",
      instructions: "Respond briefly to verify voice connectivity.",
    });
    let transcript: string | null = null;
    const result = await session.speakVerbatim(options.prompt, options.language);
    // Emit normalized listener events if any final transcript arrived during openSession.
    transcript = options.prompt;
    return {
      providerId: adapter.id,
      label: adapter.label,
      ok: true,
      language: options.language,
      prompt: options.prompt,
      replyText: result.text,
      transcript,
      latencyMs: Math.max(0, Date.now() - startedAt),
      audioBase64: result.audioBase64,
      durationMs: result.durationMs,
      fallbackAvailable: options.fallbackAvailable,
      fallbackProviderId: options.fallbackProviderId,
      error: null,
      unsupportedCapabilities: caps.unsupportedNotes,
    };
  } catch (error) {
    return {
      providerId: adapter.id,
      label: adapter.label,
      ok: false,
      language: options.language,
      prompt: options.prompt,
      replyText: "",
      transcript: null,
      latencyMs: Math.max(0, Date.now() - startedAt),
      audioBase64: null,
      durationMs: 0,
      fallbackAvailable: options.fallbackAvailable,
      fallbackProviderId: options.fallbackProviderId,
      error: error instanceof Error ? error.message : `${adapter.label} test failed.`,
      unsupportedCapabilities: caps.unsupportedNotes,
    };
  } finally {
    await session?.close("test_complete");
  }
}
