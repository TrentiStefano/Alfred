import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { NormalizedVoiceEvent } from "@alfred/protocol";
import {
  createOpenAiRealtimeVoiceAdapter,
  createTurnTranscript,
  voiceProvidersFromEnv,
} from "../index.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()?.();
});

function port(address: AddressInfo | string | null): string {
  if (address === null || typeof address === "string") throw new Error("No port.");
  return String(address.port);
}

async function startSocketServer(onConnection: (ws: WebSocket) => void): Promise<string> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  wss.on("connection", onConnection);
  await once(wss, "listening");
  closers.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        resolve();
      });
    });
  });
  return `ws://127.0.0.1:${port(wss.address())}/v1/realtime`;
}

function readJson(raw: unknown): Record<string, unknown> {
  return JSON.parse((raw as Buffer).toString("utf8")) as Record<string, unknown>;
}

/** Sophon-Realtime as measured in #232: it reports speech but never its words. */
async function startSophon() {
  let socket: WebSocket | undefined;
  const received: Record<string, unknown>[] = [];
  const freed: boolean[] = [];
  const emit = (event: object) => socket?.send(JSON.stringify(event));
  const url = await startSocketServer((ws) => {
    socket = ws;
    let created = false;
    ws.on("message", (raw) => {
      const message = readJson(raw);
      received.push(message);
      if (!created) emit({ type: "session.created" });
      created = true;
      if (message.type === "session.update") emit({ type: "session.updated" });
      if (message.type === "session.close") {
        // It handles this a little later; a caller that has hung up by then keeps its place.
        ws.once("pong", () => {
          freed.push(ws.readyState === ws.OPEN);
          ws.close();
        });
        ws.ping();
      }
      if (message.type === "response.cancel") {
        emit({
          type: "error",
          error: { code: "response_not_active", message: "Response is already complete" },
        });
      }
    });
  });
  return {
    url,
    received,
    /** For each `session.close`, whether the caller was still there when Sophon handled it. */
    freed,
    emit,
    reply(text: string, pcm: Buffer, status = "completed") {
      emit({ type: "response.created" });
      emit({ type: "response.output_audio_transcript.delta", delta: text });
      emit({
        type: "response.output_audio.delta",
        delta: pcm.toString("base64"),
        sample_rate_hz: 24_000,
      });
      emit({ type: "response.output_audio.done" });
      emit({ type: "response.done", response: { status } });
    },
  };
}

/** A synthesizer whose speech lasts 100 ms a sentence; `gate` holds it back. */
async function startSynthesizer(gate?: Promise<void>) {
  const said: unknown[] = [];
  const pcm = Buffer.alloc(4800, 1);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(pcm.length, 40);
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      said.push(readJson(Buffer.concat(chunks)).input);
      void (gate ?? Promise.resolve()).then(() => {
        response.writeHead(200, { "content-type": "audio/wav" }).end(Buffer.concat([header, pcm]));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  );
  return { url: `http://127.0.0.1:${port(server.address())}/v1/audio/speech`, said };
}

/** A recognizer that answers each commit with the next of `words`. */
async function startRecognizer(words: string[]) {
  const heard: Buffer[] = [];
  const updates: Record<string, unknown>[] = [];
  let socket: WebSocket | undefined;
  const url = await startSocketServer((ws) => {
    socket = ws;
    ws.send(JSON.stringify({ type: "session.created" }));
    ws.on("message", (raw, isBinary) => {
      if (isBinary) {
        heard.push(raw as Buffer);
        return;
      }
      const message = readJson(raw);
      if (message.type === "session.update") {
        updates.push(message.session as Record<string, unknown>);
        ws.send(JSON.stringify({ type: "session.updated" }));
      }
      if (message.type === "input_audio_buffer.commit") {
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: words.shift() ?? "",
          }),
        );
        ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
      }
    });
  });
  return { url, heard, updates, drop: () => socket?.terminate() };
}

async function openCall(words: string[], speechGate?: Promise<void>) {
  const engine = await startSophon();
  const synthesizer = await startSynthesizer(speechGate);
  const recognizer = await startRecognizer(words);
  const adapter = createOpenAiRealtimeVoiceAdapter({
    id: "sophon",
    label: "Sophon",
    kind: "openai-realtime",
    endpointUrl: engine.url,
    model: "sophon-realtime-flash",
    transcriptionUrl: recognizer.url,
    synthesisUrl: synthesizer.url,
  });
  const session = await adapter.openSession({
    sessionId: "sophon-call",
    language: "it",
    agentId: "main",
    agentName: "Alfred",
  });
  closers.push(() => session.close("test"));
  const events: NormalizedVoiceEvent[] = [];
  session.onEvent((event) => events.push(event));
  const types = () => events.map((event) => event.type);
  return { engine, recognizer, synthesizer, session, events, types };
}

describe("a Sophon engine with a separate recognizer", () => {
  it("sends both engines the Profile's audio at the rate they hear", async () => {
    const { engine, recognizer, session } = await openCall([]);
    expect(session.capabilities().pcmFormat.sampleRateHz).toBe(16_000);
    expect(recognizer.updates).toEqual([
      { input_audio_transcription: { language: "it", sample_rate: 16_000 }, turn_detection: null },
    ]);
    const frame = Buffer.from([1, 2, 3, 4]);
    session.sendAudio(frame);
    await expect.poll(() => recognizer.heard).toEqual([frame]);
    await expect
      .poll(() => engine.received.at(-1))
      .toEqual({ type: "input_audio_buffer.append", audio: frame.toString("base64") });
  });

  it("gives a turn with a pause in it as one transcript when the engine replies", async () => {
    const { engine, events, types } = await openCall(["Mi consigli un nome", "per una pianta"]);
    engine.emit({ type: "input_audio_buffer.speech_started" });
    engine.emit({ type: "input_audio_buffer.speech_stopped" });
    engine.emit({ type: "input_audio_buffer.speech_started" });
    engine.emit({ type: "input_audio_buffer.speech_stopped" });
    const pcm = Buffer.alloc(480, 1);
    engine.reply("Certo", pcm);

    await expect.poll(() => types().includes("transcript_final")).toBe(true);
    await expect.poll(() => types().includes("response_done")).toBe(true);
    expect(events.filter((event) => event.type === "transcript_final")).toEqual([
      { type: "transcript_final", text: "Mi consigli un nome per una pianta" },
    ]);
    // Said before any reply, so the daemon holds the reply until it has routed the turn.
    expect(types()[0]).toBe("transcript_partial");
    expect(events.find((event) => event.type === "audio_out")).toEqual({
      type: "audio_out",
      pcm16Base64: pcm.toString("base64"),
      sampleRateHz: 24_000,
    });
    expect(events.find((event) => event.type === "response_delta")).toMatchObject({
      text: "Certo",
    });
  });

  it("ends the turn at the reply even when the end of speech was never reported", async () => {
    const { engine, events } = await openCall(["Ciao Alfred, come stai?"]);
    engine.emit({ type: "input_audio_buffer.speech_started" });
    engine.reply("Bene", Buffer.alloc(480, 1));
    await expect
      .poll(() => events)
      .toContainEqual({ type: "transcript_final", text: "Ciao Alfred, come stai?" });
  });

  it("says exact text through the synthesizer, sentence by sentence", async () => {
    const { synthesizer, engine, session, events } = await openCall([]);
    const text = "Elimino la nota? Dimmi sì o no.";
    await expect(session.speakVerbatim(text, "it")).resolves.toMatchObject({
      text,
      durationMs: 200,
    });
    expect(synthesizer.said).toEqual(["Elimino la nota?", "Dimmi sì o no."]);
    const audio = events.filter((event) => event.type === "audio_out");
    expect(audio).toHaveLength(2);
    expect(audio.every((event) => event.verbatim === true)).toBe(true);
    expect(engine.received.map((message) => message.type)).not.toContain("response.create");
  });

  it("drops exact speech the Profile interrupts, but not when only the engine's reply is withheld", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { synthesizer, session, types } = await openCall([], gate);
    const kept = session.speakVerbatim("Ho chiesto a Alfred.", "it");
    await expect.poll(() => synthesizer.said.length).toBe(1);
    await session.interrupt("routed_by_daemon");
    release();
    await expect(kept).resolves.toMatchObject({ durationMs: 100 });

    const dropped = session.speakVerbatim("Elimino la nota?", "it");
    const heard = types().filter((type) => type === "audio_out").length;
    await session.interrupt("barge_in");
    await expect(dropped).rejects.toThrow();
    expect(types().filter((type) => type === "audio_out")).toHaveLength(heard);
  });

  it("synthesizes a short sentence once however often it is said", async () => {
    const { synthesizer, session, types } = await openCall([]);
    await session.speakVerbatim("Ho chiesto a Alfred.", "it");
    await session.speakVerbatim("Ho chiesto a Alfred.", "it");
    expect(synthesizer.said).toEqual(["Ho chiesto a Alfred."]);
    expect(types().filter((type) => type === "audio_out")).toHaveLength(2);
    const long = "Questa frase è abbastanza lunga da non valere la pena di ricordarla.";
    await session.speakVerbatim(long, "it");
    await session.speakVerbatim(long, "it");
    expect(synthesizer.said.slice(1)).toEqual([long, long]);
  });

  it("does not report a cancel that came after the reply had ended", async () => {
    const { engine, session, types } = await openCall([]);
    await session.interrupt("barge_in");
    engine.reply("Certo", Buffer.alloc(480, 1));
    await expect.poll(() => types().includes("response_done")).toBe(true);
    expect(types()).not.toContain("error");
  });

  it("reports a reply the engine cancelled as interrupted", async () => {
    const { engine, events, types } = await openCall([]);
    engine.reply("Allora", Buffer.alloc(480, 1), "cancelled");
    await expect.poll(() => types().includes("interrupted")).toBe(true);
    expect(events.find((event) => event.type === "response_done")).toMatchObject({
      text: "Allora",
      completed: false,
    });
  });

  it("ends the call when the recognizer goes away, and frees the engine's place", async () => {
    const { engine, recognizer, events } = await openCall([]);
    recognizer.drop();
    await expect
      .poll(() => events)
      .toContainEqual(
        expect.objectContaining({ type: "error", code: "session_closed", retryable: true }),
      );
    await expect.poll(() => engine.received.at(-1)).toEqual({ type: "session.close" });
  });

  it("stays connected until the engine has freed the call's place", async () => {
    const { engine, session } = await openCall([]);
    await session.close("device_gone");
    expect(engine.freed).toEqual([true]);
  });

  it("does not open a call without its recognizer, and frees the engine's place", async () => {
    const engine = await startSophon();
    const adapter = createOpenAiRealtimeVoiceAdapter({
      id: "sophon",
      label: "Sophon",
      kind: "openai-realtime",
      endpointUrl: engine.url,
      model: "sophon-realtime-flash",
      transcriptionUrl: "ws://127.0.0.1:9/none",
    });
    await expect(
      adapter.openSession({
        sessionId: "no-recognizer",
        language: "en",
        agentId: "main",
        agentName: "Alfred",
      }),
    ).rejects.toThrow(/recognizer is unavailable/);
    await expect.poll(() => engine.freed).toEqual([true]);
  });

  it("does not open a call whose recognizer went away while the engine was starting", async () => {
    let greet: (() => void) | undefined;
    const engineUrl = await startSocketServer((ws) => {
      ws.on("message", (raw) => {
        const { type } = readJson(raw);
        if (type === "session.update") {
          greet = () => {
            ws.send(JSON.stringify({ type: "session.updated" }));
          };
        }
        if (type === "session.close") greet?.();
      });
    });
    const recognizer = await startRecognizer([]);
    const opening = createOpenAiRealtimeVoiceAdapter({
      id: "sophon",
      label: "Sophon",
      kind: "openai-realtime",
      endpointUrl: engineUrl,
      model: "sophon-realtime-flash",
      transcriptionUrl: recognizer.url,
    }).openSession({
      sessionId: "early-loss",
      language: "en",
      agentId: "main",
      agentName: "Alfred",
    });
    const refused = expect(opening).rejects.toThrow(/recognizer closed unexpectedly/);
    await expect.poll(() => recognizer.updates.length).toBe(1);
    recognizer.drop();
    await refused;
  });

  it("reads its addresses from the host environment and refuses remote ones", () => {
    const { configs } = voiceProvidersFromEnv({
      ALFRED_OPENAI_REALTIME_VOICE_URL: "ws://127.0.0.1:8000/v1/realtime",
      ALFRED_OPENAI_REALTIME_VOICE_TRANSCRIPTION_URL: "ws://192.0.2.1:8080/asr",
      ALFRED_OPENAI_REALTIME_VOICE_SYNTHESIS_URL: "http://127.0.0.1:8080/v1/audio/speech",
    });
    const config = configs[0];
    if (config === undefined) throw new Error("No provider.");
    expect(config).toMatchObject({
      transcriptionUrl: "ws://192.0.2.1:8080/asr",
      synthesisUrl: "http://127.0.0.1:8080/v1/audio/speech",
    });
    const availability = createOpenAiRealtimeVoiceAdapter(config).availability();
    expect(availability.available).toBe(false);
    expect(availability.reason).toMatch(/loopback/);
  });

  it("is unavailable without a recognizer, and says no exact text without a synthesizer", () => {
    const adapter = createOpenAiRealtimeVoiceAdapter({
      id: "sophon",
      label: "Sophon",
      kind: "openai-realtime",
      endpointUrl: "ws://127.0.0.1:8000/v1/realtime",
      model: "sophon-realtime-flash",
    });
    expect(adapter.availability()).toMatchObject({ available: false });
    expect(adapter.availability().reason).toMatch(/transcription URL/);
    expect(adapter.capabilities().verbatimDelivery).toBe(false);
  });
});

describe("turn transcript", () => {
  function collect() {
    const finals: string[] = [];
    const partials: string[] = [];
    let commits = 0;
    let stuck = 0;
    const turn = createTurnTranscript({
      onStuck: () => {
        stuck += 1;
      },
      commit: () => {
        commits += 1;
      },
      onPartial: (text) => partials.push(text),
      onFinal: (text) => finals.push(text),
      unansweredTurnMs: 3000,
    });
    return { turn, finals, partials, commits: () => commits, stuck: () => stuck };
  }

  it("waits for the words when the reply starts first", () => {
    const { turn, finals } = collect();
    turn.speechStarted();
    turn.speechStopped();
    turn.replyStarted();
    expect(finals).toEqual([]);
    turn.heard("Ciao");
    expect(finals).toEqual([]);
    turn.committed();
    expect(finals).toEqual(["Ciao"]);
    turn.replyStarted();
    expect(finals).toEqual(["Ciao"]);
  });

  it("ends a turn the engine never answers", () => {
    vi.useFakeTimers();
    const { turn, finals } = collect();
    turn.speechStarted();
    turn.speechStopped();
    turn.heard("Buonanotte");
    turn.committed();
    vi.advanceTimersByTime(2999);
    expect(finals).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(finals).toEqual(["Buonanotte"]);
  });

  it("keeps speech that starts before the last turn's words arrive as the next turn", () => {
    const { turn, finals, partials } = collect();
    turn.speechStarted();
    turn.speechStopped();
    turn.replyStarted();
    turn.speechStarted();
    turn.heard("First");
    turn.committed();
    expect(finals).toEqual(["First"]);
    expect(partials.at(-1)).toBe("");
    turn.speechStopped();
    turn.heard("Second");
    turn.committed();
    turn.replyStarted();
    expect(finals).toEqual(["First", "Second"]);
  });

  it("keeps two turns apart when both wait for their words", () => {
    const { turn, finals } = collect();
    turn.speechStarted();
    turn.speechStopped();
    turn.replyStarted();
    turn.speechStarted();
    turn.speechStopped();
    turn.replyStarted();
    turn.heard("First");
    turn.committed();
    expect(finals).toEqual(["First"]);
    turn.heard("Second");
    turn.committed();
    expect(finals).toEqual(["First", "Second"]);
  });

  it("says when the recognizer stops answering", () => {
    vi.useFakeTimers();
    const { turn, stuck } = collect();
    turn.speechStarted();
    turn.speechStopped();
    turn.committed();
    vi.advanceTimersByTime(60_000);
    expect(stuck()).toBe(0);
    turn.speechStarted();
    turn.speechStopped();
    vi.advanceTimersByTime(10_000);
    expect(stuck()).toBe(1);
  });

  it("still ends the turn when nothing was recognized", () => {
    const { turn, finals } = collect();
    turn.speechStarted();
    turn.replyStarted();
    turn.heard("");
    turn.committed();
    expect(finals).toEqual([""]);
  });

  it("keeps words the recognizer finishes in the middle of a long turn", () => {
    const { turn, finals } = collect();
    turn.speechStarted();
    turn.heard("Raccontami una lunga storia");
    turn.speechStopped();
    turn.heard("con tanti dettagli");
    turn.committed();
    turn.replyStarted();
    expect(finals).toEqual(["Raccontami una lunga storia con tanti dettagli"]);
  });
});
