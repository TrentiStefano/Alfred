// Adapter for an OpenAI Realtime-compatible full-duplex server such as Sophon-Realtime on vLLM-Omni.
// It streams 16 kHz float frames the way Sophon's own warm-up client does and normalizes server events.

import { WebSocket, type RawData } from "ws";
import { MIC_RATE } from "./audio.ts";
import {
  now,
  type Candidate,
  type Language,
  type VoiceEvent,
  type VoiceSession,
} from "./session.ts";

export interface RealtimeOptions {
  id: string;
  url: string;
  voice: string;
  /** Per-language system instructions; omit a language to use the server's built-in prompt. */
  instructions: Partial<Record<Language, string>>;
  /**
   * Language the server uses for its own turn-taking prompt and voice, when it should differ from
   * the call's language (Sophon's turn check only has Chinese and English wording).
   */
  turnLanguage?: string;
  settings: Record<string, string | number | boolean>;
}

/** Event types seen per session, so the evidence documents the provider's real protocol. */
export const protocolSeen = new Map<string, number>();

/** Decodes a WebSocket text frame whatever buffer shape `ws` delivered it in. */
export function utf8(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(new Uint8Array(data)).toString("utf8");
}

function text(event: Record<string, unknown>): string | undefined {
  const value = event.delta ?? event.transcript ?? event.text;
  return typeof value === "string" ? value : undefined;
}

export function realtimeCandidate(options: RealtimeOptions): Candidate {
  return {
    id: options.id,
    implementation: "real",
    speechStack: "complete",
    settings: { ...options.settings, url: options.url, voice: options.voice },
    async open(language) {
      const ws = new WebSocket(options.url, { maxPayload: 64 * 1024 * 1024 });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => {
          resolve();
        });
        ws.once("error", reject);
      });
      const listeners: ((event: VoiceEvent) => void)[] = [];
      const emit = (event: VoiceEvent) => {
        for (const listener of listeners) listener(event);
      };
      const base = options.instructions[language];
      const update = (instructions: string | undefined) => {
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              modalities: ["audio", "text"],
              input_audio_format: "pcm_f32le",
              output_audio_format: "pcm16",
              voice: options.voice,
              turn_detection: { type: "server_vad" },
              ...(instructions === undefined ? {} : { instructions }),
              extra_body: { auto_response: true, language: options.turnLanguage ?? language },
            },
          }),
        );
      };
      ws.on("message", (data) => {
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(utf8(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof event.type === "string" ? event.type : "unknown";
        protocolSeen.set(type, (protocolSeen.get(type) ?? 0) + 1);
        const atMs = now();
        if (/^response\.(output_)?audio\.delta$/.test(type)) {
          const delta = typeof event.delta === "string" ? event.delta : "";
          emit({ kind: "reply-audio", atMs, bytes: Math.floor((delta.length * 3) / 4) });
        } else if (/^response\.(output_)?(audio_transcript|text)\.delta$/.test(type)) {
          const value = text(event);
          if (value !== undefined) emit({ kind: "reply-text", atMs, text: value });
        } else if (type === "response.done") {
          const response = event.response as Record<string, unknown> | undefined;
          const status = typeof response?.status === "string" ? response.status : "completed";
          emit({ kind: "reply-done", atMs, cancelled: status !== "completed" });
        } else if (type === "response.cancelled") {
          emit({ kind: "reply-done", atMs, cancelled: true });
        } else if (type === "input_audio_buffer.speech_started") {
          emit({ kind: "user-speech-started", atMs });
        } else if (type === "conversation.item.input_audio_transcription.completed") {
          const value = text(event);
          if (value !== undefined) emit({ kind: "user-transcript", atMs, text: value });
        } else if (type === "error") {
          const error = event.error as Record<string, unknown> | undefined;
          const message = typeof error?.message === "string" ? error.message : "provider error";
          emit({ kind: "error", atMs, message });
        }
      });
      ws.on("close", () => {
        emit({ kind: "error", atMs: now(), message: "session closed" });
      });
      update(base);
      const session: VoiceSession = {
        sendFrame(frame) {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString(
                "base64",
              ),
              format: "pcm_f32le",
              sample_rate_hz: MIC_RATE,
            }),
          );
        },
        setContext(context) {
          update(`${base ?? ""}\n\n${context}`.trim());
          return Promise.resolve();
        },
        onEvent(listener) {
          listeners.push(listener);
        },
        async close() {
          ws.removeAllListeners("close");
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session.close" }));
          ws.close();
          await new Promise((resolve) => setTimeout(resolve, 200));
        },
      };
      return session;
    },
  };
}
