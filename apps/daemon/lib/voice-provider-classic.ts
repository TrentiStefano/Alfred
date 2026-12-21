import { WebSocket } from "ws";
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
import { synthesizeWav, wavPcm16 } from "./voice-reply.ts";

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
      const ws = new WebSocket(recognition.url, { handshakeTimeout: 5000, maxPayload: 64 * 1024 });
      const listeners = new Set<(event: NormalizedVoiceEvent) => void>();
      const emit = (event: NormalizedVoiceEvent) => {
        for (const listener of listeners) listener(event);
      };
      let closed = false;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (msg: string) => {
          if (settled) return;
          settled = true;
          reject(new Error(msg));
        };
        ws.on("error", () => {
          fail(`${config.label} recognizer is unavailable.`);
        });
        ws.on("close", () => {
          fail(`${config.label} recognizer closed during handshake.`);
        });
        ws.on("message", (raw) => {
          const text = Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Buffer.from(raw).toString("utf8");
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(text) as Record<string, unknown>;
          } catch {
            return;
          }
          if (payload.type === "session.created") {
            ws.send(
              JSON.stringify({
                type: "session.update",
                session: {
                  input_audio_transcription: { language: options.language, sample_rate: 16_000 },
                },
              }),
            );
          } else if (payload.type === "session.updated") {
            if (!settled) {
              settled = true;
              emit({ type: "ready", providerId: config.id, capabilities: caps });
              resolve();
            }
          } else if (
            payload.type === "conversation.item.input_audio_transcription.delta" &&
            typeof payload.transcript === "string"
          ) {
            emit({ type: "transcript_partial", text: payload.transcript });
          } else if (
            payload.type === "conversation.item.input_audio_transcription.completed" &&
            typeof payload.transcript === "string"
          ) {
            emit({ type: "transcript_final", text: payload.transcript.trim() });
          }
        });
      });

      return {
        providerId: config.id,
        capabilities() {
          return caps;
        },
        sendAudio(pcm16: Buffer) {
          if (closed || ws.readyState !== WebSocket.OPEN) {
            throw new Error(`${config.label} session is closed.`);
          }
          ws.send(normalizePcm16Chunk(pcm16), { binary: true });
        },
        commitInput() {
          if (!closed && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
          }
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
        async speakVerbatim(text, language = "en") {
          const ac = new AbortController();
          const { wav, durationMs } = await synthesizeWav(synthesisUrl, text, language, ac.signal);
          // A call hears the speech as the streaming engines' audio: frames of PCM16, in order.
          const decoded = wavPcm16(wav);
          if (decoded !== undefined && !closed) {
            const chunkBytes = Math.max(2, Math.round(decoded.sampleRateHz * 0.2) * 2);
            for (let start = 0; start < decoded.pcm.length; start += chunkBytes) {
              emit({
                type: "audio_out",
                pcm16Base64: decoded.pcm.subarray(start, start + chunkBytes).toString("base64"),
                sampleRateHz: decoded.sampleRateHz,
                ...(start === 0 ? { text } : {}),
              });
            }
          }
          return { text, audioBase64: wav.toString("base64"), durationMs };
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close(closeReason = "closed") {
          if (closed) return Promise.resolve();
          closed = true;
          ws.close(1000, closeReason.slice(0, 60));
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
