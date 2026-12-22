import { WebSocket, type RawData } from "ws";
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

const HANDSHAKE_TIMEOUT_MS = 5000;

function parseRawJson(data: RawData): Record<string, unknown> | undefined {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  return typeof parsed === "object" && parsed !== null
    ? (parsed as Record<string, unknown>)
    : undefined;
}

function asLanguage(value: unknown): VoiceSpokenLanguage | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.toLowerCase().split("-")[0];
  return code === "it" || code === "en" ? code : undefined;
}

interface PendingVerbatim {
  text: string;
  sampleRateHz: number;
  pcmChunks: Buffer[];
  transcriptParts: string[];
  resolve: (result: { text: string; audioBase64: string | null; durationMs: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Adapter speaking an OpenAI Realtime-compatible WebSocket protocol on loopback.
 * Auth keys stay strictly in the daemon->loopback upgrade header.
 */
export function createOpenAiRealtimeVoiceAdapter(
  config: VoiceProviderConfig,
): VoiceProviderAdapter {
  const endpoint = resolveLoopbackEndpoint(config.endpointUrl, "ws:", config.label);
  const caps: VoiceProviderCapabilities = buildCapabilities(
    {
      pcmFormat: {
        encoding: "pcm16",
        sampleRateHz: config.capabilities?.pcmFormat?.sampleRateHz ?? 24_000,
        channels: 1,
        frameMs: config.capabilities?.pcmFormat?.frameMs ?? 20,
      },
      fullDuplex: config.capabilities?.fullDuplex ?? true,
      bargeIn: config.capabilities?.bargeIn ?? true,
      partialTranscripts: config.capabilities?.partialTranscripts ?? true,
      playbackAlignment: config.capabilities?.playbackAlignment ?? true,
      contextRefresh: config.capabilities?.contextRefresh ?? true,
      verbatimDelivery: config.capabilities?.verbatimDelivery ?? true,
      languages: config.capabilities?.languages ?? ["auto", "en", "it"],
    },
    config.unsupportedExplanations,
  );

  return {
    id: config.id,
    label: config.label,
    kind: "openai-realtime",
    model: config.model?.trim() || null,
    voice: config.voice?.trim() || null,
    configured: endpoint.configured,
    isFallback: config.isFallback ?? false,
    availability() {
      return { available: endpoint.available, reason: endpoint.reason };
    },
    capabilities() {
      return caps;
    },
    async openSession(options: VoiceSessionStartOptions): Promise<VoiceProviderSession> {
      if (!endpoint.configured || endpoint.url === undefined) {
        throw new Error(endpoint.reason ?? `${config.label} endpoint is unset.`);
      }
      if (!endpoint.available) {
        throw new Error(endpoint.reason ?? `${config.label} is unavailable.`);
      }

      const headers =
        config.apiKey && config.apiKey.trim().length > 0
          ? { authorization: `Bearer ${config.apiKey.trim()}` }
          : undefined;
      // Loopback endpoints carry no query of their own (`voice-provider.ts`), so the model can go here.
      const url = config.model
        ? `${String(endpoint.url)}?model=${encodeURIComponent(config.model)}`
        : endpoint.url;
      const ws = new WebSocket(url, {
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        maxPayload: 2 * 1024 * 1024,
        ...(headers === undefined ? {} : { headers }),
      });

      const listeners = new Set<(event: NormalizedVoiceEvent) => void>();
      const emit = (event: NormalizedVoiceEvent) => {
        for (const listener of listeners) listener(event);
      };

      let closed = false;
      let interimInput = "";
      let activeResponseText: string[] = [];
      let pendingVerbatim: PendingVerbatim | undefined;

      const rejectPending = (message: string) => {
        if (pendingVerbatim === undefined) return;
        const active = pendingVerbatim;
        pendingVerbatim = undefined;
        clearTimeout(active.timer);
        active.reject(new Error(message));
      };

      const sessionInstructions =
        options.instructions ??
        `You are ${options.agentName}. Speak clearly and preserve Alfred Thread and Approval state.`;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          ws.terminate();
          reject(new Error(`${config.label} did not respond to session handshake.`));
        }, HANDSHAKE_TIMEOUT_MS);
        timer.unref();

        const failEarly = (message: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(message));
        };

        // The session is configured as soon as the socket opens: some engines (Sophon-Realtime)
        // announce `session.created` only after the client's first message. The model is fixed
        // by the connection, as in the OpenAI protocol, and is not sent in `session.update`.
        let configured = false;
        const configure = () => {
          if (configured) return;
          configured = true;
          ws.send(
            JSON.stringify({
              type: "session.update",
              session: {
                ...(config.voice ? { voice: config.voice } : {}),
                input_audio_format: "pcm16",
                output_audio_format: "pcm16",
                input_audio_transcription: {
                  language: options.language,
                  sample_rate: caps.pcmFormat.sampleRateHz,
                },
                // The device never ends a turn itself: the engine detects it. OpenAI defaults to
                // this, but some engines (Sophon-Realtime) only listen until it is asked for.
                turn_detection: { type: "server_vad" },
                instructions: sessionInstructions,
              },
            }),
          );
        };
        ws.on("open", configure);

        ws.on("error", () => {
          const reason = `${config.label} local endpoint is unavailable.`;
          if (!settled) failEarly(reason);
          else if (!closed) {
            emit({ type: "error", code: "unavailable", message: reason, retryable: true });
            rejectPending(reason);
          }
        });

        ws.on("close", () => {
          const wasSettled = settled;
          if (!wasSettled) failEarly(`${config.label} closed before becoming ready.`);
          else if (!closed) {
            closed = true;
            emit({
              type: "error",
              code: "session_closed",
              message: `${config.label} connection closed unexpectedly.`,
              retryable: true,
            });
            rejectPending(`${config.label} closed before completing speech.`);
          }
        });

        ws.on("message", (raw) => {
          let payload: Record<string, unknown> | undefined;
          try {
            payload = parseRawJson(raw);
          } catch {
            emit({
              type: "error",
              code: "protocol_error",
              message: `${config.label} sent malformed JSON.`,
              retryable: false,
            });
            return;
          }
          if (payload === undefined) return;
          const type = typeof payload.type === "string" ? payload.type : "";
          switch (type) {
            case "session.created":
              configure();
              break;
            case "session.updated":
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                emit({ type: "ready", providerId: config.id, capabilities: caps });
                resolve();
              }
              break;
            case "conversation.item.input_audio_transcription.delta": {
              if (typeof payload.transcript === "string") interimInput = payload.transcript;
              else if (typeof payload.delta === "string") interimInput += payload.delta;
              else break;
              emit({ type: "transcript_partial", text: interimInput });
              break;
            }
            case "conversation.item.input_audio_transcription.completed": {
              interimInput = "";
              if (typeof payload.transcript !== "string") break;
              const language = asLanguage(payload.language);
              emit({
                type: "transcript_final",
                text: payload.transcript.trim(),
                ...(language === undefined ? {} : { language }),
                // The input item is the utterance's identity, so a repeated final stays one turn.
                ...(typeof payload.item_id === "string" && payload.item_id.length <= 190
                  ? { turnId: `input:${payload.item_id}` }
                  : {}),
              });
              break;
            }
            case "response.audio.delta": {
              if (typeof payload.delta !== "string" || payload.delta.length === 0) break;
              const rate =
                typeof payload.sample_rate === "number"
                  ? payload.sample_rate
                  : caps.pcmFormat.sampleRateHz;
              emit({
                type: "audio_out",
                pcm16Base64: payload.delta,
                sampleRateHz: rate,
              });
              if (pendingVerbatim !== undefined) {
                pendingVerbatim.sampleRateHz = rate;
                pendingVerbatim.pcmChunks.push(Buffer.from(payload.delta, "base64"));
              }
              break;
            }
            case "response.audio_transcript.delta": {
              if (typeof payload.delta === "string") {
                if (pendingVerbatim !== undefined) {
                  pendingVerbatim.transcriptParts.push(payload.delta);
                } else {
                  activeResponseText.push(payload.delta);
                  emit({
                    type: "response_delta",
                    text: payload.delta,
                    ...(typeof payload.item_id === "string" ? { turnId: payload.item_id } : {}),
                  });
                }
              }
              break;
            }
            case "playback.mark":
            case "conversation.item.truncated": {
              const offsetMs =
                typeof payload.audio_end_ms === "number" && payload.audio_end_ms >= 0
                  ? Math.round(payload.audio_end_ms)
                  : typeof payload.offset_ms === "number" && payload.offset_ms >= 0
                    ? Math.round(payload.offset_ms)
                    : 0;
              emit({
                type: "playback_mark",
                offsetMs,
                ...(typeof payload.item_id === "string" ? { itemId: payload.item_id } : {}),
              });
              break;
            }
            case "response.cancelled": {
              const cancelledText = activeResponseText.join("");
              activeResponseText = [];
              if (pendingVerbatim === undefined) {
                emit({
                  type: "response_done",
                  text: cancelledText,
                  completed: false,
                  ...(typeof payload.item_id === "string" ? { turnId: payload.item_id } : {}),
                });
              }
              emit({
                type: "interrupted",
                ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
                ...(typeof payload.item_id === "string" ? { turnId: payload.item_id } : {}),
              });
              rejectPending("Speech was interrupted.");
              break;
            }
            case "response.audio.done":
            case "response.done": {
              if (pendingVerbatim !== undefined) {
                const active = pendingVerbatim;
                pendingVerbatim = undefined;
                clearTimeout(active.timer);
                const pcm = Buffer.concat(active.pcmChunks);
                const wav = pcm.length > 0 ? pcm16ToWav(pcm, active.sampleRateHz) : null;
                const durationMs = pcm16DurationMs(pcm.length, active.sampleRateHz);
                const reply = active.transcriptParts.join("").trim() || active.text;
                active.resolve({
                  text: reply,
                  audioBase64: wav === null ? null : wav.toString("base64"),
                  durationMs,
                });
              } else if (type === "response.done") {
                const full =
                  typeof payload.transcript === "string"
                    ? payload.transcript
                    : activeResponseText.join("");
                activeResponseText = [];
                emit({
                  type: "response_done",
                  text: full,
                  completed: true,
                  ...(typeof payload.item_id === "string" ? { turnId: payload.item_id } : {}),
                });
              }
              break;
            }
            case "error": {
              const errObj =
                typeof payload.error === "object" && payload.error !== null
                  ? (payload.error as Record<string, unknown>)
                  : payload;
              const message =
                typeof errObj.message === "string" && errObj.message.trim().length > 0
                  ? errObj.message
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
          const normalized = normalizePcm16Chunk(pcm16);
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: normalized.toString("base64"),
            }),
          );
        },
        commitInput() {
          ensureOpen();
          ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        },
        interrupt(reason?: string) {
          return promiseCall(() => {
            ensureOpen();
            requireCapability("bargeIn");
            ws.send(JSON.stringify({ type: "response.cancel", ...(reason ? { reason } : {}) }));
            emit({ type: "interrupted", ...(reason ? { reason } : {}) });
          });
        },
        updateContext(context: VoiceContextUpdate) {
          return promiseCall(() => {
            ensureOpen();
            requireCapability("contextRefresh");
            const parts = [
              `Active Agent: ${context.agentName} (${context.agentId}).`,
              ...(context.language ? [`Preferred language: ${context.language}.`] : []),
              ...(context.capabilitySummary
                ? [`Permissions & capabilities: ${context.capabilitySummary}`]
                : []),
              ...(context.instructions ? [context.instructions] : []),
              ...(context.threadSummary ? [`Thread context: ${context.threadSummary}`] : []),
              ...(context.surfaceSummary ? [`Visible Surface: ${context.surfaceSummary}`] : []),
            ];
            ws.send(
              JSON.stringify({
                type: "conversation.item.create",
                item: {
                  type: "message",
                  role: "system",
                  content: [{ type: "input_text", text: parts.join(" ") }],
                },
              }),
            );
            ws.send(
              JSON.stringify({
                type: "session.update",
                session: { instructions: parts.join(" ") },
              }),
            );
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
                if (pendingVerbatim === entry) {
                  pendingVerbatim = undefined;
                  reject(new Error(`${config.label} timed out while speaking.`));
                }
              }, TEST_EXCHANGE_TIMEOUT_MS);
              timer.unref();
              const entry: PendingVerbatim = {
                text: trimmed,
                sampleRateHz: caps.pcmFormat.sampleRateHz,
                pcmChunks: [],
                transcriptParts: [],
                resolve,
                reject,
                timer,
              };
              pendingVerbatim = entry;
              ws.send(
                JSON.stringify({
                  type: "response.create",
                  response: {
                    modalities: ["audio", "text"],
                    instructions: `Speak verbatim without changing wording: ${trimmed}`,
                    metadata: { verbatim: true, text: trimmed, ...(language ? { language } : {}) },
                  },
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
