import { WebSocket } from "ws";
import type {
  NormalizedVoiceEvent,
  VoiceProviderCapabilities,
  VoiceProviderTestResult,
  VoiceSpokenLanguage,
} from "@alfred/protocol";
import {
  TEST_EXCHANGE_TIMEOUT_MS,
  UnsupportedCapabilityError,
  buildCapabilities,
  capabilityExplanation,
  executeSessionTestExchange,
  normalizePcm16Chunk,
  pcm16DurationMs,
  pcm16ToWav,
  promiseCall,
  resolveLoopbackEndpoint,
  resolveSpokenLanguage,
  type VoiceContextUpdate,
  type VoiceProviderAdapter,
  type VoiceProviderConfig,
  type VoiceProviderSession,
  type VoiceSessionStartOptions,
} from "./voice-provider.ts";
import { rawToBuffer } from "./voice-recognizer.ts";

const HANDSHAKE_TIMEOUT_MS = 5000;

interface PendingSpeech {
  text: string;
  sampleRateHz: number;
  pcmChunks: Buffer[];
  transcriptParts: string[];
  resolve: (result: { text: string; audioBase64: string | null; durationMs: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Adapter for Alfred's local full-duplex PCM + NDJSON WebSocket voice engines
 * (e.g. a local llama/sophon/custom duplex runner bound on loopback).
 * Endpoint URLs and credentials remain strictly on the daemon host.
 */
export function createLocalPcmVoiceAdapter(config: VoiceProviderConfig): VoiceProviderAdapter {
  const endpoint = resolveLoopbackEndpoint(config.endpointUrl, "ws:", config.label);
  const defaultCaps: VoiceProviderCapabilities = buildCapabilities(
    {
      pcmFormat: {
        encoding: "pcm16",
        sampleRateHz: config.capabilities?.pcmFormat?.sampleRateHz ?? 16_000,
        channels: 1,
        frameMs: config.capabilities?.pcmFormat?.frameMs ?? 20,
      },
      fullDuplex: config.capabilities?.fullDuplex ?? true,
      bargeIn: config.capabilities?.bargeIn ?? true,
      partialTranscripts: config.capabilities?.partialTranscripts ?? true,
      // Explicitly omit fine playback alignment by default so capability checks & UI
      // can demonstrate clear unsupported-capability reporting without breaking swap.
      playbackAlignment: config.capabilities?.playbackAlignment ?? false,
      contextRefresh: config.capabilities?.contextRefresh ?? true,
      verbatimDelivery: config.capabilities?.verbatimDelivery ?? true,
      languages: config.capabilities?.languages ?? ["auto", "en", "it"],
    },
    config.unsupportedExplanations,
  );

  return {
    id: config.id,
    label: config.label,
    kind: "local-pcm",
    model: config.model?.trim() || null,
    voice: config.voice?.trim() || null,
    configured: endpoint.configured,
    isFallback: config.isFallback ?? false,
    availability() {
      return { available: endpoint.available, reason: endpoint.reason };
    },
    capabilities() {
      return defaultCaps;
    },
    async openSession(options: VoiceSessionStartOptions): Promise<VoiceProviderSession> {
      if (!endpoint.configured || endpoint.url === undefined) {
        throw new Error(endpoint.reason ?? `${config.label} endpoint is unset.`);
      }
      if (!endpoint.available) {
        throw new Error(endpoint.reason ?? `${config.label} is unavailable.`);
      }

      let caps = defaultCaps;
      const ws = new WebSocket(endpoint.url, {
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: 2 * 1024 * 1024,
      });

      const listeners = new Set<(event: NormalizedVoiceEvent) => void>();
      const emit = (event: NormalizedVoiceEvent) => {
        for (const listener of listeners) listener(event);
      };

      let closed = false;
      let activeResponseText: string[] = [];
      let pendingSpeech: PendingSpeech | undefined;

      const rejectPending = (message: string) => {
        if (pendingSpeech === undefined) return;
        const active = pendingSpeech;
        pendingSpeech = undefined;
        clearTimeout(active.timer);
        active.reject(new Error(message));
      };

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error(`${config.label} did not acknowledge local-pcm hello.`));
        }, HANDSHAKE_TIMEOUT_MS);
        timer.unref();

        ws.once("open", () => {
          ws.send(
            JSON.stringify({
              op: "hello",
              protocol: "alfred-local-pcm-v1",
              model: config.model ?? undefined,
              voice: config.voice ?? undefined,
              language: options.language,
              agentId: options.agentId,
              agentName: options.agentName,
              sampleRateHz: caps.pcmFormat.sampleRateHz,
              frameMs: caps.pcmFormat.frameMs,
              ...(config.apiKey && config.apiKey.trim().length > 0
                ? { apiKey: config.apiKey.trim() }
                : {}),
            }),
          );
        });

        ws.on("error", () => {
          const reason = `${config.label} local endpoint is unavailable.`;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(reason));
          } else if (!closed) {
            emit({ type: "error", code: "unavailable", message: reason, retryable: true });
            rejectPending(reason);
          }
        });

        ws.on("close", () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`${config.label} closed before hello_ack.`));
          } else if (!closed) {
            closed = true;
            emit({
              type: "error",
              code: "session_closed",
              message: `${config.label} connection closed unexpectedly.`,
              retryable: true,
            });
            rejectPending(`${config.label} closed before finishing speech.`);
          }
        });

        ws.on("message", (raw, isBinary) => {
          if (isBinary) {
            const pcm = rawToBuffer(raw);
            if (pcm.length === 0) return;
            const pcmBase64 = pcm.toString("base64");
            emit({
              type: "audio_out",
              pcm16Base64: pcmBase64,
              sampleRateHz: caps.pcmFormat.sampleRateHz,
              ...(pendingSpeech === undefined ? {} : { verbatim: true }),
            });
            if (pendingSpeech !== undefined) {
              pendingSpeech.pcmChunks.push(pcm);
            }
            return;
          }

          let payload: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(rawToBuffer(raw).toString("utf8"));
            if (typeof parsed !== "object" || parsed === null) return;
            payload = parsed as Record<string, unknown>;
          } catch {
            emit({
              type: "error",
              code: "protocol_error",
              message: `${config.label} emitted invalid control frame.`,
              retryable: false,
            });
            return;
          }

          const eventName = typeof payload.event === "string" ? payload.event : "";
          switch (eventName) {
            case "hello_ack": {
              if (typeof payload.capabilities === "object" && payload.capabilities !== null) {
                const remoteCaps = payload.capabilities as Partial<VoiceProviderCapabilities>;
                caps = buildCapabilities(
                  { ...defaultCaps, ...remoteCaps },
                  config.unsupportedExplanations,
                );
              }
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                emit({ type: "ready", providerId: config.id, capabilities: caps });
                resolve();
              }
              break;
            }
            case "asr_partial":
              if (typeof payload.text === "string") {
                emit({ type: "transcript_partial", text: payload.text });
              }
              break;
            case "asr_final": {
              if (typeof payload.text !== "string") break;
              const lang =
                payload.language === "it" || payload.language === "en"
                  ? payload.language
                  : undefined;
              emit({
                type: "transcript_final",
                text: payload.text.trim(),
                ...(lang === undefined ? {} : { language: lang }),
              });
              break;
            }
            case "tts_chunk": {
              if (typeof payload.pcm16Base64 !== "string") break;
              const rate =
                typeof payload.sampleRateHz === "number"
                  ? payload.sampleRateHz
                  : caps.pcmFormat.sampleRateHz;
              emit({
                type: "audio_out",
                pcm16Base64: payload.pcm16Base64,
                sampleRateHz: rate,
                ...(pendingSpeech === undefined ? {} : { verbatim: true }),
                ...(typeof payload.text === "string" ? { text: payload.text } : {}),
                ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
              });
              if (typeof payload.text === "string" && pendingSpeech === undefined) {
                activeResponseText.push(payload.text);
                emit({
                  type: "response_delta",
                  text: payload.text,
                  ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
                });
              }
              if (pendingSpeech !== undefined) {
                pendingSpeech.sampleRateHz = rate;
                pendingSpeech.pcmChunks.push(Buffer.from(payload.pcm16Base64, "base64"));
                if (typeof payload.text === "string") {
                  pendingSpeech.transcriptParts.push(payload.text);
                }
              }
              break;
            }
            case "tts_done": {
              if (pendingSpeech !== undefined) {
                const active = pendingSpeech;
                pendingSpeech = undefined;
                clearTimeout(active.timer);
                const pcm = Buffer.concat(active.pcmChunks);
                const wav = pcm.length > 0 ? pcm16ToWav(pcm, active.sampleRateHz) : null;
                const durationMs = pcm16DurationMs(pcm.length, active.sampleRateHz);
                const text =
                  (typeof payload.text === "string" ? payload.text : "") ||
                  active.transcriptParts.join("").trim() ||
                  active.text;
                active.resolve({
                  text,
                  audioBase64: wav === null ? null : wav.toString("base64"),
                  durationMs,
                });
              } else {
                const text =
                  (typeof payload.text === "string" ? payload.text : "") ||
                  activeResponseText.join("");
                activeResponseText = [];
                emit({
                  type: "response_done",
                  text,
                  completed: true,
                  ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
                });
              }
              break;
            }
            case "interrupted":
              {
                const interruptedText =
                  typeof payload.text === "string" ? payload.text : activeResponseText.join("");
                activeResponseText = [];
                if (pendingSpeech === undefined) {
                  emit({
                    type: "response_done",
                    text: interruptedText,
                    completed: false,
                    ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
                  });
                }
                emit({
                  type: "interrupted",
                  ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
                  ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
                });
                rejectPending("Speech was interrupted.");
                break;
              }
              break;
            case "error": {
              const message =
                typeof payload.message === "string" && payload.message.trim().length > 0
                  ? payload.message
                  : `${config.label} returned an error.`;
              emit({ type: "error", code: "protocol_error", message, retryable: true });
              rejectPending(message);
              break;
            }
          }
        });
      });

      const ensureOpen = () => {
        if (closed || ws.readyState !== WebSocket.OPEN) {
          throw new Error(`${config.label} session is closed.`);
        }
      };

      const requireCapability = (
        flag: keyof Pick<
          VoiceProviderCapabilities,
          "bargeIn" | "contextRefresh" | "verbatimDelivery"
        >,
      ) => {
        if (!caps[flag]) {
          const explanation = capabilityExplanation(caps, flag);
          emit({
            type: "error",
            code: "unsupported_capability",
            message: explanation,
            retryable: false,
            capability: flag,
          });
          throw new UnsupportedCapabilityError(flag, explanation);
        }
      };

      return {
        providerId: config.id,
        capabilities() {
          return caps;
        },
        sendAudio(pcm16: Buffer) {
          ensureOpen();
          ws.send(normalizePcm16Chunk(pcm16), { binary: true });
        },
        commitInput() {
          ensureOpen();
          ws.send(JSON.stringify({ op: "commit" }));
        },
        interrupt(reason?: string) {
          return promiseCall(() => {
            ensureOpen();
            requireCapability("bargeIn");
            ws.send(JSON.stringify({ op: "interrupt", ...(reason ? { reason } : {}) }));
            emit({ type: "interrupted", ...(reason ? { reason } : {}) });
          });
        },
        updateContext(context: VoiceContextUpdate) {
          return promiseCall(() => {
            ensureOpen();
            requireCapability("contextRefresh");
            ws.send(JSON.stringify({ op: "context", ...context }));
          });
        },
        async speakVerbatim(text: string, language?: VoiceSpokenLanguage) {
          ensureOpen();
          requireCapability("verbatimDelivery");
          const trimmed = text.trim();
          if (!trimmed) return { text: "", audioBase64: null, durationMs: 0 };
          return new Promise<{ text: string; audioBase64: string | null; durationMs: number }>(
            (resolve, reject) => {
              rejectPending("Superseded by a newer verbatim utterance.");
              const timer = setTimeout(() => {
                if (pendingSpeech === entry) {
                  pendingSpeech = undefined;
                  reject(new Error(`${config.label} timed out while speaking.`));
                }
              }, TEST_EXCHANGE_TIMEOUT_MS);
              timer.unref();
              const entry: PendingSpeech = {
                text: trimmed,
                sampleRateHz: caps.pcmFormat.sampleRateHz,
                pcmChunks: [],
                transcriptParts: [],
                resolve,
                reject,
                timer,
              };
              pendingSpeech = entry;
              ws.send(
                JSON.stringify({
                  op: "speak_verbatim",
                  text: trimmed,
                  ...(language ? { language } : {}),
                }),
              );
            },
          );
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close(reason = "closed") {
          if (closed) return;
          closed = true;
          rejectPending(`${config.label} session closed (${reason}).`);
          await new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            ws.once("close", () => {
              resolve();
            });
            ws.close(1000, reason.slice(0, 60));
          });
        },
      };
    },
    async testExchange(input): Promise<VoiceProviderTestResult> {
      return executeSessionTestExchange(this, {
        ...input,
        language: resolveSpokenLanguage(input.language),
      });
    },
  };
}
