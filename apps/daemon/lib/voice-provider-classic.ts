import type {
  NormalizedVoiceEvent,
  VoiceProviderCapabilities,
  VoiceProviderTestResult,
} from "@alfred/protocol";
import {
  TEST_EXCHANGE_TIMEOUT_MS,
  UnsupportedCapabilityError,
  buildCapabilities,
  capabilityExplanation,
  normalizePcm16Chunk,
  resolveLoopbackEndpoint,
  resolveSpokenLanguage,
  type VoiceProviderAdapter,
  type VoiceProviderConfig,
  type VoiceProviderSession,
  type VoiceSessionStartOptions,
} from "./voice-provider.ts";
import { openRecognizer } from "./voice-recognizer.ts";
import { speakExactly } from "./voice-exact-speech.ts";
import { synthesizeWav } from "./voice-reply.ts";

/**
 * Turn-based local ASR (WebSocket) + TTS (HTTP WAV) adapter matching Alfred's
 * existing `/voice` + `/voice/reply` pipeline. Serves both as a selectable option
 * and as the explicit fallback when realtime providers are unset or unavailable.
 */
export function createClassicAsrTtsVoiceAdapter(config: VoiceProviderConfig): VoiceProviderAdapter {
  const recognition = resolveLoopbackEndpoint(config.endpointUrl, "ws:", `${config.label} ASR`);
  const synthesis = resolveLoopbackEndpoint(config.synthesisUrl, "http:", `${config.label} TTS`);
  const configured = recognition.configured && synthesis.configured;
  const available = recognition.available && synthesis.available;
  const reason = !recognition.available
    ? recognition.reason
    : !synthesis.available
      ? synthesis.reason
      : null;

  const caps: VoiceProviderCapabilities = buildCapabilities(
    {
      pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
      fullDuplex: false,
      bargeIn: false,
      partialTranscripts: true,
      playbackAlignment: false,
      contextRefresh: false,
      verbatimDelivery: true,
      languages: ["auto", "en", "it"],
      ...config.capabilities,
    },
    config.unsupportedExplanations,
  );

  return {
    id: config.id,
    label: config.label,
    kind: "classic-asr-tts",
    model: config.model?.trim() || "turn-based-asr-tts",
    voice: config.voice?.trim() || "default",
    configured,
    isFallback: config.isFallback ?? true,
    availability() {
      return { available, reason };
    },
    capabilities() {
      return caps;
    },
    async openSession(options: VoiceSessionStartOptions): Promise<VoiceProviderSession> {
      if (!configured || recognition.url === undefined || synthesis.url === undefined) {
        throw new Error(reason ?? `${config.label} is unset.`);
      }
      if (!available) {
        throw new Error(reason ?? `${config.label} is unavailable.`);
      }
      const synthesisUrl = synthesis.url;
      const listeners = new Set<(event: NormalizedVoiceEvent) => void>();
      const emit = (event: NormalizedVoiceEvent) => {
        for (const listener of listeners) listener(event);
      };
      let closed = false;
      const speech = new AbortController();
      const recognizer = await openRecognizer({
        url: recognition.url,
        label: config.label,
        language: options.language,
        endsTurns: true,
        onPartial: (text) => {
          emit({ type: "transcript_partial", text });
        },
        onFinal: (text) => {
          emit({ type: "transcript_final", text });
        },
        onLost: () => {
          closed = true;
          speech.abort();
          emit({
            type: "error",
            code: "session_closed",
            message: `${config.label} recognizer closed unexpectedly.`,
            retryable: true,
          });
        },
      });

      return {
        providerId: config.id,
        capabilities() {
          return caps;
        },
        sendAudio(pcm16: Buffer) {
          if (closed) throw new Error(`${config.label} session is closed.`);
          recognizer.sendAudio(normalizePcm16Chunk(pcm16));
        },
        commitInput() {
          recognizer.commit();
        },
        interrupt() {
          const explanation = capabilityExplanation(caps, "bargeIn");
          emit({
            type: "error",
            code: "unsupported_capability",
            message: explanation,
            retryable: false,
            capability: "bargeIn",
          });
          return Promise.reject(new UnsupportedCapabilityError("bargeIn", explanation));
        },
        updateContext() {
          const explanation = capabilityExplanation(caps, "contextRefresh");
          emit({
            type: "error",
            code: "unsupported_capability",
            message: explanation,
            retryable: false,
            capability: "contextRefresh",
          });
          return Promise.reject(new UnsupportedCapabilityError("contextRefresh", explanation));
        },
        speakVerbatim(text, language = "en") {
          if (closed) return Promise.reject(new Error(`${config.label} session is closed.`));
          return speakExactly(synthesisUrl, text, language, speech.signal, emit);
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close(closeReason = "closed") {
          if (closed) return Promise.resolve();
          closed = true;
          speech.abort();
          recognizer.close(closeReason);
          return Promise.resolve();
        },
      };
    },
    async testExchange(input): Promise<VoiceProviderTestResult> {
      const language = resolveSpokenLanguage(input.language);
      if (!available || synthesis.url === undefined || recognition.url === undefined) {
        return {
          providerId: config.id,
          label: config.label,
          ok: false,
          language,
          prompt: input.prompt,
          replyText: "",
          transcript: null,
          latencyMs: 0,
          audioBase64: null,
          durationMs: 0,
          fallbackAvailable: input.fallbackAvailable,
          fallbackProviderId: input.fallbackProviderId,
          error: reason ?? `${config.label} is unavailable.`,
          unsupportedCapabilities: caps.unsupportedNotes,
        };
      }
      const startedAt = Date.now();
      const reply = language === "it" ? "Voce classica pronta." : "Classic voice pipeline ready.";
      const ac = new AbortController();
      const timer = setTimeout(() => {
        ac.abort();
      }, TEST_EXCHANGE_TIMEOUT_MS);
      timer.unref();
      try {
        const { wav, durationMs } = await synthesizeWav(synthesis.url, reply, language, ac.signal);
        return {
          providerId: config.id,
          label: config.label,
          ok: true,
          language,
          prompt: input.prompt,
          replyText: reply,
          transcript: input.prompt,
          latencyMs: Math.max(0, Date.now() - startedAt),
          audioBase64: wav.toString("base64"),
          durationMs,
          fallbackAvailable: input.fallbackAvailable,
          fallbackProviderId: input.fallbackProviderId,
          error: null,
          unsupportedCapabilities: caps.unsupportedNotes,
        };
      } catch (error) {
        return {
          providerId: config.id,
          label: config.label,
          ok: false,
          language,
          prompt: input.prompt,
          replyText: "",
          transcript: null,
          latencyMs: Math.max(0, Date.now() - startedAt),
          audioBase64: null,
          durationMs: 0,
          fallbackAvailable: input.fallbackAvailable,
          fallbackProviderId: input.fallbackProviderId,
          error: error instanceof Error ? error.message : `${config.label} failed test exchange.`,
          unsupportedCapabilities: caps.unsupportedNotes,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
