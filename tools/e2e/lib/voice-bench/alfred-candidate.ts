// Adapter that speaks to a voice engine through Alfred itself (#232): the daemon's
// `/voice/realtime` endpoint, as the Desktop and iPhone apps do. The engine is whichever one the
// daemon offers under `providerId`, so the measurements include Alfred's routing, reply gate,
// spoken acknowledgments and Agent hand-off, not only the engine.

import { WebSocket } from "ws";
import { utf8 } from "./realtime-candidate.ts";
import {
  now,
  type Candidate,
  type Language,
  type VoiceEvent,
  type VoiceSession,
} from "./session.ts";

export interface AlfredDaemon {
  /** `http://127.0.0.1:<port>` of a daemon with the voice engine configured. */
  origin: string;
  username: string;
  password: string;
}

export interface AlfredOptions {
  id: string;
  /** The daemon's id for the engine, as Settings → Voice engine lists it. */
  providerId: string;
  /** The daemon to call; its Agent replies in `language`. */
  daemon: (language: Language) => Promise<AlfredDaemon>;
  settings: Record<string, string | number | boolean>;
}

/** A reply ended when the device has played it all and no more came within this time. */
const REPLY_GAP_MS = 400;

/** Frame types the daemon sent per run, so the evidence documents what the device saw. */
export const alfredFramesSeen = new Map<string, number>();

/** Converts one float frame to the little-endian PCM16 the daemon takes from a device. */
export function toPcm16(frame: Float32Array): Buffer {
  const out = Buffer.alloc(frame.length * 2);
  for (let i = 0; i < frame.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, frame[i] ?? 0));
    out.writeInt16LE(Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff), i * 2);
  }
  return out;
}

/**
 * Maps one daemon frame to the benchmark's events. `speaking` tracks whether the Profile's
 * utterance already started, so only its first partial transcript marks its onset. The end of a
 * reply is not a frame: what Alfred says for the Agent has none, so playback decides it.
 */
export function alfredEvent(
  frame: Record<string, unknown>,
  atMs: number,
  state: { speaking: boolean },
): VoiceEvent | undefined {
  switch (frame.type) {
    case "audio_out": {
      const pcm = typeof frame.pcm16Base64 === "string" ? frame.pcm16Base64 : "";
      return { kind: "reply-audio", atMs, bytes: Math.floor((pcm.length * 3) / 4) };
    }
    case "response_delta":
      return typeof frame.text === "string"
        ? { kind: "reply-text", atMs, text: frame.text }
        : undefined;
    case "interrupted":
      return { kind: "reply-done", atMs, cancelled: true };
    case "transcript_partial":
      if (state.speaking) return undefined;
      state.speaking = true;
      return { kind: "user-speech-started", atMs };
    case "flush":
      // The daemon stopped playback for the Profile's speech: the device hears silence from here.
      if (frame.reason !== "barge_in" || state.speaking) return undefined;
      state.speaking = true;
      return { kind: "user-speech-started", atMs };
    case "transcript_final":
      state.speaking = false;
      return typeof frame.text === "string"
        ? { kind: "user-transcript", atMs, text: frame.text }
        : undefined;
    case "error":
      return {
        kind: "error",
        atMs,
        message: typeof frame.message === "string" ? frame.message : "voice error",
      };
    default:
      return undefined;
  }
}

async function signIn(daemon: AlfredDaemon): Promise<string> {
  const response = await fetch(`${daemon.origin}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: daemon.username, password: daemon.password }),
  });
  const body = (await response.json()) as { token?: unknown };
  if (typeof body.token !== "string") throw new Error("Could not sign in to the daemon.");
  return body.token;
}

export function alfredCandidate(options: AlfredOptions): Candidate {
  return {
    id: options.id,
    implementation: "real",
    speechStack: "complete",
    settings: {
      ...options.settings,
      path: "alfred /voice/realtime",
      providerId: options.providerId,
    },
    async open(language: Language) {
      const daemon = await options.daemon(language);
      const token = await signIn(daemon);
      const ws = new WebSocket(`${daemon.origin.replace(/^http/, "ws")}/voice/realtime`, {
        maxPayload: 64 * 1024 * 1024,
      });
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
      const state = { speaking: false };
      // The daemon holds the microphone's echo window open until the device says playback ended.
      let playedUntil = 0;
      let playing: NodeJS.Timeout | undefined;
      const play = (frame: Record<string, unknown>) => {
        if (typeof frame.pcm16Base64 !== "string" || typeof frame.sampleRateHz !== "number") return;
        const samples = Buffer.byteLength(frame.pcm16Base64, "base64") / 2;
        playedUntil = Math.max(playedUntil, now()) + (samples / frame.sampleRateHz) * 1000;
        clearTimeout(playing);
        playing = setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          ws.send(JSON.stringify({ type: "playback_done", playbackEpoch: frame.playbackEpoch }));
          playing = setTimeout(() => {
            emit({ kind: "reply-done", atMs: now(), cancelled: false });
          }, REPLY_GAP_MS);
        }, playedUntil - now());
      };
      let ready: () => void = () => undefined;
      let failed: (error: Error) => void = () => undefined;
      const started = new Promise<void>((resolve, reject) => {
        ready = resolve;
        failed = reject;
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(utf8(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof frame.type === "string" ? frame.type : "unknown";
        alfredFramesSeen.set(type, (alfredFramesSeen.get(type) ?? 0) + 1);
        if (type === "ready") ready();
        if (type === "audio_out") play(frame);
        if (type === "flush") {
          clearTimeout(playing);
          playedUntil = 0;
        }
        if (type === "error") {
          failed(new Error(typeof frame.message === "string" ? frame.message : "voice error"));
        }
        const event = alfredEvent(frame, now(), state);
        if (event !== undefined) emit(event);
        // Exact speech carries its words on its audio; the engine's own reply sends them apart.
        if (type === "audio_out" && typeof frame.text === "string") {
          emit({ kind: "reply-text", atMs: now(), text: `${frame.text} ` });
        }
      });
      ws.on("close", () => {
        emit({ kind: "error", atMs: now(), message: "session closed" });
      });
      ws.send(
        JSON.stringify({
          type: "start",
          token,
          language,
          providerId: options.providerId,
          sampleRateHz: 16_000,
          frameMs: 20,
          // The benchmark plays its prompts digitally, so there is no speaker echo to cancel.
          clientAec: true,
          jitterBufferMs: 0,
        }),
      );
      await started;
      const session: VoiceSession = {
        sendFrame(frame) {
          if (ws.readyState === WebSocket.OPEN) ws.send(toPcm16(frame), { binary: true });
        },
        setContext(context) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "context", surfaceSummary: context }));
          }
          return Promise.resolve();
        },
        onEvent(listener) {
          listeners.push(listener);
        },
        async close() {
          clearTimeout(playing);
          ws.removeAllListeners("close");
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop" }));
          ws.close();
          await new Promise((resolve) => setTimeout(resolve, 200));
        },
      };
      return session;
    },
  };
}
