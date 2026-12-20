// Provider-independent contract the benchmark drives. Each candidate adapter turns its own
// protocol into these normalized events so every stack runs the same synthetic dialogue.

import { FRAME_MS, FRAME_SAMPLES, type Pcm } from "./audio.ts";

export type Language = "en" | "it";

export type VoiceEvent =
  | { kind: "reply-audio"; atMs: number; bytes: number }
  | { kind: "reply-text"; atMs: number; text: string }
  | { kind: "reply-done"; atMs: number; cancelled: boolean }
  | { kind: "user-speech-started"; atMs: number }
  | { kind: "user-transcript"; atMs: number; text: string }
  | { kind: "error"; atMs: number; message: string };

export interface VoiceSession {
  /** Sends one 80 ms, 16 kHz microphone frame. */
  sendFrame(frame: Float32Array): void;
  /** Replaces the live background context (Alfred's Thread, Surface or result summary). */
  setContext(context: string): Promise<void>;
  onEvent(listener: (event: VoiceEvent) => void): void;
  close(): Promise<void>;
}

export interface Candidate {
  id: string;
  implementation: "real" | "fake";
  speechStack: "complete" | "text-only";
  /** Versions, settings and components, recorded verbatim in the evidence. */
  settings: Record<string, string | number | boolean>;
  open(language: Language): Promise<VoiceSession>;
}

export const now = (): number => performance.now();

/**
 * A continuously open microphone: one frame every 80 ms, silence unless an utterance is queued.
 * Full-duplex providers expect the stream to keep flowing while they speak.
 */
export class Microphone {
  private readonly queue: {
    samples: Float32Array;
    startMs?: number;
    done: (span: { startMs: number; endMs: number }) => void;
  }[] = [];
  private offset = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private next = 0;

  private readonly session: VoiceSession;

  constructor(session: VoiceSession) {
    this.session = session;
  }

  start(): void {
    this.next = now();
    this.tick();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** Queues speech; resolves with when its first and last frames were sent. */
  say(pcm: Pcm): Promise<{ startMs: number; endMs: number }> {
    return new Promise((done) => {
      this.queue.push({ samples: pcm.samples, done });
    });
  }

  private tick(): void {
    const frame = new Float32Array(FRAME_SAMPLES);
    const current = this.queue[0];
    if (current !== undefined) {
      current.startMs ??= now();
      frame.set(current.samples.subarray(this.offset, this.offset + FRAME_SAMPLES));
      this.offset += FRAME_SAMPLES;
    }
    this.session.sendFrame(frame);
    if (current !== undefined && this.offset >= current.samples.length) {
      this.queue.shift();
      this.offset = 0;
      current.done({ startMs: current.startMs ?? now(), endMs: now() });
    }
    this.next += FRAME_MS;
    this.timer = setTimeout(
      () => {
        this.tick();
      },
      Math.max(0, this.next - now()),
    );
  }
}
