import type { IncomingMessage, ServerResponse } from "node:http";
import { detect } from "tinyld";
import type { ThreadSnapshot } from "@alfred/protocol";
import type { ProfileAccess } from "./profiles.ts";
import { readJson, voiceAccount } from "./profile-http.ts";
import { localServiceUrl } from "./local-service-url.ts";
import { speakableSentences, type Speakable } from "./speakable-text.ts";

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_CHARACTERS = 12_000;
const SYNTHESIS_TIMEOUT_MS = 45_000;
const TURN_WAIT_MS = 60_000;
const LANGUAGE_CONFIRMATION_LETTERS = 20;

type Language = "en" | "it";

/** Synthesizes one sentence into a PCM WAV buffer and validates its duration. */
export async function synthesizeWav(
  synthesisUrl: URL,
  text: string,
  language: Language,
  signal: AbortSignal,
): Promise<{ wav: Buffer; durationMs: number }> {
  const audio = await fetch(synthesisUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: text, language, response_format: "wav" }),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(SYNTHESIS_TIMEOUT_MS)]),
  });
  if (
    !audio.ok ||
    audio.body === null ||
    audio.headers.get("content-type")?.split(";")[0] !== "audio/wav"
  ) {
    await audio.body?.cancel();
    throw new Error("The speech synthesizer did not return audio.");
  }
  const reader = audio.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    const chunk: unknown = next.value;
    if (!(chunk instanceof Uint8Array)) {
      await reader.cancel();
      throw new Error("The speech synthesizer returned unreadable audio.");
    }
    bytes += chunk.byteLength;
    if (bytes > MAX_AUDIO_BYTES) {
      await reader.cancel();
      throw new Error("The speech synthesizer returned too much audio.");
    }
    chunks.push(chunk);
  }
  const wav = Buffer.concat(chunks);
  const durationMs = wavDurationMs(wav);
  if (durationMs === undefined) throw new Error("The speech synthesizer returned bad audio.");
  return { wav, durationMs };
}

/** Duration in milliseconds of a PCM WAV file, or undefined when it is not one. */
export function wavDurationMs(wav: Uint8Array): number | undefined {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4).values());
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const size = view.getUint32(offset + 4, true);
    if (tag(offset) === "fmt " && offset + 20 <= wav.byteLength) {
      byteRate = view.getUint32(offset + 16, true);
    } else if (tag(offset) === "data") {
      if (byteRate === 0) return undefined;
      const bytes = Math.min(size, wav.byteLength - offset - 8);
      return Math.round((bytes / byteRate) * 1000);
    }
    offset += 8 + size + (size % 2);
  }
  return undefined;
}

/** The samples of a mono PCM16 WAV file and their rate, or undefined when it is not one. */
export function wavPcm16(wav: Buffer): { pcm: Buffer; sampleRateHz: number } | undefined {
  const tag = (offset: number) => wav.toString("latin1", offset, offset + 4);
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined;
  let format: { channels: number; sampleRateHz: number; bits: number } | undefined;
  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const size = wav.readUInt32LE(offset + 4);
    if (tag(offset) === "fmt " && offset + 24 <= wav.byteLength) {
      format = {
        channels: wav.readUInt16LE(offset + 10),
        sampleRateHz: wav.readUInt32LE(offset + 12),
        bits: wav.readUInt16LE(offset + 22),
      };
    } else if (tag(offset) === "data") {
      if (format?.channels !== 1 || format.bits !== 16) return undefined;
      const end = Math.min(offset + 8 + size, wav.byteLength);
      return { pcm: wav.subarray(offset + 8, end), sampleRateHz: format.sampleRateHz };
    }
    offset += 8 + size + (size % 2);
  }
  return undefined;
}

function letters(text: string): number {
  return (text.match(/\p{L}/gu) ?? []).length;
}

export function replyText(thread: ThreadSnapshot, requestId: string) {
  const ownerIndex = thread.messages.findLastIndex(
    (message) => message.role === "owner" && message.requestId === requestId,
  );
  if (ownerIndex < 0) {
    return thread.messages.some((message) => message.requestId === requestId)
      ? ("superseded" as const)
      : ("missing" as const);
  }
  const rest = thread.messages.slice(ownerIndex + 1);
  const next = rest.findIndex((message) => message.role === "owner");
  const replies = (next < 0 ? rest : rest.slice(0, next)).filter(
    (message) => message.role === "agent" && message.handoff === undefined,
  );
  if (next >= 0 && replies.length === 0) return "superseded" as const;
  const failed = replies.some((message) => message.status === "error");
  const done =
    next >= 0 ||
    (thread.status !== "streaming" &&
      !thread.approvals?.length &&
      replies.length > 0 &&
      replies.every((message) => message.status !== "streaming"));
  return {
    text: replies
      .map((message) => message.text.trim())
      .filter(Boolean)
      .join("\n\n"),
    done,
    failed: failed || replies.some((message) => message.status === "interrupted"),
  };
}

/**
 * POST /voice/reply streams one voice turn's reply as newline-delimited JSON, one line per frame:
 * `{"type":"sentence","index":0,"text":"…","language":"it","durationMs":1200,"audio":"<base64 WAV>"}`
 * (`audio` is null and `durationMs` 0 for a caption-only stand-in), then `{"type":"done","sentences":n}`
 * or `{"type":"error","message":"…"}`. Errors before the first frame use plain HTTP statuses.
 */
export function createVoiceReply(synthesisUrl: string, profiles: ProfileAccess) {
  const synthesis = localServiceUrl(synthesisUrl, "http:", "The speech synthesizer");
  const synthesizing = new Set<string>();

  return async (req: IncomingMessage, res: ServerResponse) => {
    const signedIn = voiceAccount(profiles.store, req, res);
    if (signedIn === undefined) return;
    const { account, token } = signedIn;
    const status = (code: number) => res.writeHead(code).end();

    if (synthesizing.has(account.id)) {
      status(429);
      return;
    }

    const request = await readJson(req, 2048);
    if (
      request === null ||
      typeof request !== "object" ||
      !("requestId" in request) ||
      typeof request.requestId !== "string" ||
      request.requestId.length === 0 ||
      request.requestId.length > 200 ||
      !("language" in request) ||
      (request.language !== "en" && request.language !== "it" && request.language !== "auto")
    ) {
      status(400);
      return;
    }
    const requestId = request.requestId;
    const fallbackLanguage: Language =
      "fallbackLanguage" in request && request.fallbackLanguage === "it" ? "it" : "en";
    let language: Language | undefined = request.language === "auto" ? undefined : request.language;

    const aborted = new AbortController();
    const stop = () => {
      aborted.abort();
    };
    res.once("close", stop);
    synthesizing.add(account.id);

    let wake: (() => void) | undefined;
    let dirty = true;
    const poke = () => {
      dirty = true;
      wake?.();
    };
    aborted.signal.addEventListener("abort", poke);
    const turnTimer = setTimeout(stop, TURN_WAIT_MS);
    let unsubscribe: (() => void) | undefined;
    let sent = 0;
    const held: Speakable[] = [];

    const isAborted = () => aborted.signal.aborted;
    const stillSignedIn = () => profiles.store.authenticate(token)?.id === account.id;
    const fail = (code: number, message: string) => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) status(code);
      else res.end(`${JSON.stringify({ type: "error", message })}\n`);
    };
    const write = (frame: unknown) => {
      if (!res.headersSent) res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify(frame)}\n`);
    };

    const synthesize = (text: string, voice: Language) =>
      synthesizeWav(synthesis, text, voice, aborted.signal);

    const emit = async (item: Speakable, voice: Language) => {
      if (!stillSignedIn()) {
        stop();
        if (!res.headersSent) status(401);
        else res.end();
        return;
      }
      if (!item.spoken) {
        write({
          type: "sentence",
          index: sent,
          text: item.text,
          language: voice,
          durationMs: 0,
          audio: null,
        });
      } else {
        const { wav, durationMs } = await synthesize(item.text, voice);
        if (aborted.signal.aborted) return;
        write({
          type: "sentence",
          index: sent,
          text: item.text,
          language: voice,
          durationMs,
          audio: wav.toString("base64"),
        });
      }
      sent++;
    };

    try {
      const runtime = await profiles.runtimeFor(account.id);
      const first = await runtime.getSnapshot();
      const subscription = await runtime.subscribeThread(first.id, poke);
      unsubscribe = () => {
        subscription.unsubscribe();
      };
      let turnSeen = false;
      while (!aborted.signal.aborted) {
        if (!dirty) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        dirty = false;
        const reply = replyText(await runtime.getSnapshot(first.id), requestId);
        if (reply === "superseded") {
          fail(409, "A newer turn replaced this one.");
          return;
        }
        if (reply === "missing") continue;
        if (!turnSeen) {
          turnSeen = true;
          clearTimeout(turnTimer);
        }
        if (reply.failed) {
          fail(422, "The reply did not finish.");
          return;
        }
        if (reply.text.length > MAX_INPUT_CHARACTERS) {
          fail(413, "The reply is too long to speak.");
          return;
        }
        const items = speakableSentences(reply.text, reply.done);
        const fresh = items.slice(sent + held.length);
        held.push(...fresh);
        if (language === undefined) {
          const confirming = held.find(
            (item) => item.spoken && letters(item.text) >= LANGUAGE_CONFIRMATION_LETTERS,
          );
          if (confirming !== undefined) {
            const found = detect(confirming.text, { only: ["it", "en"] });
            language = found === "it" || found === "en" ? found : fallbackLanguage;
          } else if (reply.done) {
            language = fallbackLanguage;
          }
        }
        if (language !== undefined) {
          while (held.length > 0 && !isAborted()) {
            const item = held[0];
            if (item === undefined) break;
            await emit(item, language);
            held.shift();
          }
        }
        if (isAborted()) return;
        if (reply.done && held.length === 0) {
          if (sent === 0) status(204);
          else {
            write({ type: "done", sentences: sent });
            res.end();
          }
          return;
        }
        if (reply.done) dirty = true;
      }
    } catch {
      if (!aborted.signal.aborted) fail(503, "Alfred could not speak the reply.");
    } finally {
      clearTimeout(turnTimer);
      unsubscribe?.();
      res.off("close", stop);
      synthesizing.delete(account.id);
      if (isAborted() && !res.writableEnded && !res.destroyed) {
        if (!res.headersSent) res.writeHead(408);
        res.end();
      }
    }
  };
}
