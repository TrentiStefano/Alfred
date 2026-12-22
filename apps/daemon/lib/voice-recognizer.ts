import { WebSocket, type RawData } from "ws";
import type { VoiceLanguage } from "@alfred/protocol";

const HANDSHAKE_TIMEOUT_MS = 5000;

/** The sample rate the loopback recognizer hears. */
export const RECOGNIZER_RATE_HZ = 16_000;

export function rawToBuffer(data: RawData): Buffer {
  return Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
}

export interface RecognizerOptions {
  url: URL;
  label: string;
  language: VoiceLanguage;
  /** Whether the recognizer ends turns itself after a silence; otherwise only `commit` does. */
  endsTurns: boolean;
  /** The words heard so far in the turn that is still open. */
  onPartial: (text: string) => void;
  /** Finished words, possibly none. A long turn may bring several of these, before any `commit`. */
  onFinal: (text: string) => void;
  /** All the words up to one `commit` were given. */
  onCommitted?: () => void;
  /** The recognizer went away without being closed. */
  onLost: () => void;
}

export interface Recognizer {
  /** Mono PCM16 at `RECOGNIZER_RATE_HZ`. */
  sendAudio(pcm16: Buffer): void;
  commit(): void;
  close(reason: string): void;
}

/** Opens the loopback streaming recognizer (`ALFRED_SPEECH_RECOGNITION_URL`'s protocol). */
export async function openRecognizer(options: RecognizerOptions): Promise<Recognizer> {
  const ws = new WebSocket(options.url, {
    handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    maxPayload: 64 * 1024,
  });
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    let ready = false;
    const timer = setTimeout(() => {
      lost("did not answer.");
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref();
    const lost = (message: string) => {
      clearTimeout(timer);
      if (closed) return;
      closed = true;
      ws.terminate();
      if (ready) options.onLost();
      else reject(new Error(`${options.label} recognizer ${message}`));
    };
    ws.on("error", () => {
      lost("is unavailable.");
    });
    ws.on("close", () => {
      lost("closed during handshake.");
    });
    ws.on("message", (raw) => {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(rawToBuffer(raw).toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }
      if (payload.type === "session.created") {
        ws.send(
          JSON.stringify({
            type: "session.update",
            session: {
              input_audio_transcription: {
                language: options.language,
                sample_rate: RECOGNIZER_RATE_HZ,
              },
              ...(options.endsTurns ? {} : { turn_detection: null }),
            },
          }),
        );
      } else if (payload.type === "session.updated") {
        ready = true;
        clearTimeout(timer);
        resolve();
      } else if (payload.type === "input_audio_buffer.committed") {
        options.onCommitted?.();
      } else if (typeof payload.transcript === "string") {
        if (payload.type === "conversation.item.input_audio_transcription.delta") {
          options.onPartial(payload.transcript);
        } else if (payload.type === "conversation.item.input_audio_transcription.completed") {
          options.onFinal(payload.transcript.trim());
        }
      }
    });
  });
  const open = () => !closed && ws.readyState === WebSocket.OPEN;
  return {
    sendAudio(pcm16) {
      if (open()) ws.send(pcm16, { binary: true });
    },
    commit() {
      if (open()) ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    },
    close(reason) {
      if (closed) return;
      closed = true;
      ws.close(1000, reason.slice(0, 60));
    },
  };
}
