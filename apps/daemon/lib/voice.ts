import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { ProfileStore } from "./profiles.ts";
import { localServiceUrl } from "./local-service-url.ts";
import { rawDataToUtf8 } from "./ws-data.ts";

const MAX_AUDIO_BYTES = 16_000 * 2 * 120;
const MAX_PENDING_AUDIO_BYTES = 64 * 1024;
const RECOGNIZER_TIMEOUT = 10_000;

export interface VoiceOptions {
  recognitionUrl: string;
  synthesisUrl?: string;
}

type Start = { token: string; language: "auto" | "en" | "it"; mode: "voice" | "dictation" };

function jsonObject(data: RawData): Record<string, unknown> {
  const json: unknown = JSON.parse(rawDataToUtf8(data));
  return typeof json === "object" && json !== null && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {};
}

function startOptions(message: Record<string, unknown>): Start | undefined {
  const { type, token, language, mode } = message;
  if (
    type !== "start" ||
    typeof token !== "string" ||
    token.length > 512 ||
    (language !== "auto" && language !== "en" && language !== "it") ||
    (mode !== "voice" && mode !== "dictation")
  ) {
    return undefined;
  }
  return { token, language, mode };
}

export function createVoiceEndpoint(options: VoiceOptions, profiles: ProfileStore) {
  const recognition = localServiceUrl(options.recognitionUrl, "ws:", "The speech recognizer");

  const server = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const capturing = new Set<string>();

  server.on("connection", (client: WebSocket) => {
    let recognizer: WebSocket | undefined;
    let profileId: string | undefined;
    let accessToken: string | undefined;
    let mode: Start["mode"];
    let samplesBytes = 0;
    let phase: "authenticate" | "connect" | "record" | "commit" | "closed" = "authenticate";
    const phrases: string[] = [];
    let interim = "";
    let detectedLanguage: "it" | "en" | undefined;
    let deadline: ReturnType<typeof setTimeout>;
    let sessionCheck: ReturnType<typeof setInterval> | undefined;

    function send(event: {
      type: string;
      text?: string;
      message?: string;
      language?: "it" | "en";
    }) {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(event));
    }
    function close(code: number, reason: string) {
      if (phase === "closed") return;
      phase = "closed";
      clearTimeout(deadline);
      clearInterval(sessionCheck);
      recognizer?.terminate();
      if (profileId !== undefined) capturing.delete(profileId);
      client.close(code, reason);
    }
    function fail(message: string) {
      send({ type: "error", message });
      close(1008, "voice_unavailable");
    }
    function waitFor(ms: number, message: string) {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        fail(message);
      }, ms);
      deadline.unref();
    }
    function validSession() {
      if (accessToken === undefined) return false;
      const profile = profiles.authenticate(accessToken);
      if (profile !== undefined && profile.temporary === 0 && profile.id === profileId) {
        return true;
      }
      fail("Sign in again to use voice.");
      return false;
    }
    function text() {
      return [...phrases, interim.trim()].filter(Boolean).join(" ");
    }
    function finish() {
      send({
        type: "final",
        text: phrases.join(" "),
        ...(mode === "voice" && detectedLanguage !== undefined
          ? { language: detectedLanguage }
          : {}),
      });
      close(1000, "complete");
    }
    function handleRecognition(data: RawData, language: Start["language"]) {
      if (phase === "closed" || !validSession()) return;
      const event = jsonObject(data);
      switch (event.type) {
        case "session.created":
          recognizer?.send(
            JSON.stringify({
              type: "session.update",
              session: {
                language,
                sample_rate: 16_000,
                ...(mode === "voice" ? { endpointing_ms: 850, word_timestamps: true } : {}),
              },
            }),
          );
          break;
        case "session.updated":
          if (phase !== "connect") return;
          phase = "record";
          waitFor(120_000, "Recording stopped after two minutes.");
          send({ type: "ready" });
          break;
        case "conversation.item.input_audio_transcription.delta":
          if (typeof event.transcript === "string") interim = event.transcript;
          else if (typeof event.delta === "string") interim += event.delta;
          else return;
          send({ type: "partial", text: text() });
          break;
        case "conversation.item.input_audio_transcription.completed": {
          if (typeof event.transcript !== "string") return;
          const transcript = event.transcript.trim();
          const firstWord: unknown = Array.isArray(event.words) ? event.words[0] : undefined;
          const locale =
            event.language ??
            (firstWord !== null && typeof firstWord === "object" && "language" in firstWord
              ? firstWord.language
              : undefined);
          if (typeof locale === "string") {
            const code = locale.split("-")[0];
            if (code === "it" || code === "en") detectedLanguage = code;
          }
          if (transcript) phrases.push(transcript);
          interim = "";
          if (mode === "voice" && phrases.length > 0) finish();
          else send({ type: "partial", text: text() });
          break;
        }
        case "input_audio_buffer.committed":
          if (phase === "commit") finish();
          break;
        case "error":
          fail("The local speech recognizer could not finish this recording.");
          break;
      }
    }
    function connect(start: Start) {
      const account = profiles.authenticate(start.token);
      if (account === undefined || account.temporary !== 0) {
        fail("Sign in to use voice.");
        return;
      }
      if (capturing.has(account.id)) {
        fail("A recording is already active for this Profile.");
        return;
      }
      capturing.add(account.id);
      profileId = account.id;
      accessToken = start.token;
      mode = start.mode;
      if (start.language !== "auto") detectedLanguage = start.language;
      phase = "connect";
      recognizer = new WebSocket(recognition, {
        handshakeTimeout: RECOGNIZER_TIMEOUT,
        maxPayload: 64 * 1024,
      });
      const unavailable = () => {
        if (phase !== "closed") fail("The local speech recognizer is unavailable.");
      };
      recognizer.on("message", (data) => {
        try {
          handleRecognition(data, start.language);
        } catch {
          unavailable();
        }
      });
      recognizer.on("close", unavailable);
      recognizer.on("error", unavailable);
      sessionCheck = setInterval(validSession, 1000);
      sessionCheck.unref();
      waitFor(RECOGNIZER_TIMEOUT, "The local speech recognizer did not respond.");
    }

    waitFor(5000, "Voice connection timed out.");
    client.on("message", (data, binary) => {
      if (phase === "closed") return;
      try {
        if (phase === "authenticate") {
          const start = binary ? undefined : startOptions(jsonObject(data));
          if (start === undefined) fail("Invalid voice connection.");
          else connect(start);
          return;
        }
        if (!validSession()) return;
        if (binary) {
          if (phase !== "record" || recognizer === undefined) return;
          const bytes = Buffer.isBuffer(data) ? data.length : 0;
          samplesBytes += bytes;
          if (
            !bytes ||
            bytes % 2 !== 0 ||
            samplesBytes > MAX_AUDIO_BYTES ||
            recognizer.bufferedAmount > MAX_PENDING_AUDIO_BYTES
          ) {
            fail("The recording could not be streamed.");
            return;
          }
          recognizer.send(data, { binary: true });
          return;
        }
        const { type } = jsonObject(data);
        if (type === "cancel") close(1000, "cancelled");
        else if (type === "stop" && phase === "record") {
          phase = "commit";
          recognizer?.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
          waitFor(RECOGNIZER_TIMEOUT, "The local speech recognizer did not finish in time.");
        }
      } catch {
        fail("The recording could not be streamed.");
      }
    });
    client.on("close", () => {
      close(1000, "disconnected");
    });
    client.on("error", () => {
      close(1011, "disconnected");
    });
  });

  return {
    upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
      server.handleUpgrade(request, socket, head, (client) => {
        server.emit("connection", client, request);
      });
    },
    close() {
      for (const client of server.clients) client.terminate();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      });
    },
  };
}
