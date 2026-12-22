import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type RawData } from "ws";
import type { NormalizedVoiceEvent } from "@alfred/protocol";
import {
  UnsupportedCapabilityError,
  createClassicAsrTtsVoiceAdapter,
  createLocalPcmVoiceAdapter,
  createOpenAiRealtimeVoiceAdapter,
  wavDurationMs,
  type VoiceProviderAdapter,
  type VoiceProviderConfig,
  pcm16ToWav,
} from "../index.ts";

function rawBytes(data: RawData): Buffer {
  return Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
}

interface FakeEngineHandle {
  url: string;
  receivedAuthHeaders: string[];
  receivedHelloKeys: string[];
  receivedContexts: unknown[];
  receivedBinaryPcm: Buffer[];
  interruptCount: number;
  close(): Promise<void>;
}

async function startFakeOpenAiRealtimeServer(
  options: {
    dropAfterReady?: boolean;
    /**
     * Sophon-Realtime's handshake: `session.created` only answers the client's first message, and
     * a `session.update` that names a model is refused.
     */
    sophonHandshake?: boolean;
  } = {},
): Promise<FakeEngineHandle> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const addr = wss.address() as AddressInfo;
  const handle: FakeEngineHandle = {
    url: `ws://127.0.0.1:${String(addr.port)}/v1/realtime`,
    receivedAuthHeaders: [],
    receivedHelloKeys: [],
    receivedContexts: [],
    receivedBinaryPcm: [],
    interruptCount: 0,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };

  wss.on("connection", (ws, req) => {
    const auth = req.headers.authorization;
    if (typeof auth === "string") handle.receivedAuthHeaders.push(auth);
    let created = false;
    if (options.sophonHandshake !== true) {
      created = true;
      ws.send(JSON.stringify({ type: "session.created", session: { id: "oa-1" } }));
    }

    ws.on("message", (raw) => {
      const msg = JSON.parse(rawBytes(raw).toString("utf8")) as Record<string, unknown>;
      if (!created) {
        created = true;
        ws.send(JSON.stringify({ type: "session.created", session: { id: "oa-1" } }));
      }
      switch (msg.type) {
        case "session.update":
          if (
            options.sophonHandshake === true &&
            (msg.session as { model?: unknown } | undefined)?.model !== undefined
          ) {
            ws.send(
              JSON.stringify({
                type: "error",
                error: {
                  code: "model_update_unsupported",
                  message: "session.update cannot change model for an open session",
                },
              }),
            );
            break;
          }
          ws.send(JSON.stringify({ type: "session.updated" }));
          if (
            typeof (msg.session as { instructions?: unknown } | undefined)?.instructions ===
            "string"
          ) {
            handle.receivedContexts.push(msg.session);
          }
          break;
        case "input_audio_buffer.append":
          if (options.dropAfterReady) {
            ws.terminate();
            return;
          }
          if (typeof msg.audio === "string") {
            handle.receivedBinaryPcm.push(Buffer.from(msg.audio, "base64"));
          }
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.delta",
              delta: "Buongior",
            }),
          );
          break;
        case "input_audio_buffer.commit":
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: "Buongiorno Alfred",
              language: "it",
            }),
          );
          break;
        case "conversation.item.create":
          handle.receivedContexts.push(msg.item);
          break;
        case "response.cancel":
          handle.interruptCount++;
          ws.send(JSON.stringify({ type: "response.cancelled", reason: "barge_in" }));
          break;
        case "response.create": {
          const response = (msg.response ?? {}) as { metadata?: { text?: string } };
          const text = response.metadata?.text ?? "OpenAI Realtime ready.";
          const pcm = Buffer.alloc(1600, 1);
          ws.send(
            JSON.stringify({
              type: "response.audio_transcript.delta",
              delta: text,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.audio.delta",
              delta: pcm.toString("base64"),
              sample_rate: 24_000,
            }),
          );
          ws.send(
            JSON.stringify({
              type: "playback.mark",
              item_id: "item-1",
              audio_end_ms: 42,
            }),
          );
          ws.send(JSON.stringify({ type: "response.done" }));
          break;
        }
      }
    });
  });

  return handle;
}

async function startFakeLocalPcmServer(): Promise<FakeEngineHandle> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const addr = wss.address() as AddressInfo;
  const handle: FakeEngineHandle = {
    url: `ws://127.0.0.1:${String(addr.port)}/voice/pcm`,
    receivedAuthHeaders: [],
    receivedHelloKeys: [],
    receivedContexts: [],
    receivedBinaryPcm: [],
    interruptCount: 0,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };

  wss.on("connection", (ws) => {
    ws.on("message", (raw, isBinary) => {
      if (isBinary) {
        handle.receivedBinaryPcm.push(rawBytes(raw));
        ws.send(JSON.stringify({ event: "asr_partial", text: "Buongior" }));
        return;
      }
      const msg = JSON.parse(rawBytes(raw).toString("utf8")) as Record<string, unknown>;
      switch (msg.op) {
        case "hello":
          if (typeof msg.apiKey === "string") handle.receivedHelloKeys.push(msg.apiKey);
          ws.send(JSON.stringify({ event: "hello_ack" }));
          break;
        case "commit":
          ws.send(
            JSON.stringify({ event: "asr_final", text: "Buongiorno Alfred", language: "it" }),
          );
          break;
        case "context":
          handle.receivedContexts.push(msg);
          break;
        case "interrupt":
          handle.interruptCount++;
          ws.send(JSON.stringify({ event: "interrupted", reason: "barge_in" }));
          break;
        case "speak_verbatim": {
          const text = typeof msg.text === "string" ? msg.text : "Local PCM ready.";
          const pcm = Buffer.alloc(1600, 2);
          ws.send(
            JSON.stringify({
              event: "tts_chunk",
              pcm16Base64: pcm.toString("base64"),
              sampleRateHz: 16_000,
              text,
            }),
          );
          ws.send(JSON.stringify({ event: "tts_done", text }));
          break;
        }
      }
    });
  });

  return handle;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()?.();
  }
});

interface ContractTarget {
  name: string;
  create: () => Promise<{ adapter: VoiceProviderAdapter; engine: FakeEngineHandle }>;
  expectedPlaybackAlignment: boolean;
}

const TARGETS: ContractTarget[] = [
  {
    name: "openai-realtime",
    expectedPlaybackAlignment: true,
    async create() {
      const engine = await startFakeOpenAiRealtimeServer();
      closers.push(() => engine.close());
      const adapter = createOpenAiRealtimeVoiceAdapter({
        id: "openai-realtime",
        label: "OpenAI Realtime (Local)",
        kind: "openai-realtime",
        endpointUrl: engine.url,
        model: "synthetic-realtime",
        voice: "alloy",
        apiKey: "host-secret-oa-123",
      });
      return { adapter, engine };
    },
  },
  {
    name: "local-pcm",
    expectedPlaybackAlignment: false,
    async create() {
      const engine = await startFakeLocalPcmServer();
      closers.push(() => engine.close());
      const adapter = createLocalPcmVoiceAdapter({
        id: "local-pcm",
        label: "Local PCM Realtime",
        kind: "local-pcm",
        endpointUrl: engine.url,
        model: "synthetic-realtime-large",
        voice: "alfred-warm",
        apiKey: "host-secret-pcm-456",
      });
      return { adapter, engine };
    },
  },
];

describe.each(TARGETS)("voice provider common contract: $name", (target) => {
  it("normalizes connection, PCM frames, transcripts, context, verbatim speech, interruption, and test exchange", async () => {
    const { adapter, engine } = await target.create();
    const caps = adapter.capabilities();
    expect(caps.pcmFormat.encoding).toBe("pcm16");
    expect(caps.playbackAlignment).toBe(target.expectedPlaybackAlignment);
    if (!target.expectedPlaybackAlignment) {
      const note = caps.unsupportedNotes.find((n) => n.capability === "playbackAlignment");
      expect(note?.supported).toBe(false);
      expect(note?.explanation).toMatch(/playback/i);
    }

    const testResult = await adapter.testExchange({
      prompt: "Check voice exchange",
      language: "en",
      fallbackAvailable: true,
      fallbackProviderId: "classic-asr-tts",
    });
    expect(testResult.ok).toBe(true);
    expect(testResult.replyText).toBe("Check voice exchange");
    expect(testResult.audioBase64).not.toBeNull();
    const wav = Buffer.from(testResult.audioBase64 ?? "", "base64");
    expect(wavDurationMs(wav)).toBeGreaterThan(0);

    const session = await adapter.openSession({
      sessionId: "call-1",
      language: "auto",
      agentId: "main",
      agentName: "Alfred",
    });
    const events: NormalizedVoiceEvent[] = [];
    const unsubscribe = session.onEvent((event) => events.push(event));

    // Sends odd-length PCM chunk -> normalized cleanly to even 16-bit samples.
    session.sendAudio(Buffer.from([1, 2, 3, 4, 5]));
    await expect.poll(() => engine.receivedBinaryPcm.at(-1)?.length).toBe(4);
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "transcript_partial", text: "Buongior" }));

    session.commitInput();
    await expect
      .poll(() => events)
      .toContainEqual({
        type: "transcript_final",
        text: "Buongiorno Alfred",
        language: "it",
      });

    await session.updateContext({
      agentId: "calendar",
      agentName: "Calendar Helper",
      surfaceSummary: "Shopping list open",
    });
    await expect.poll(() => engine.receivedContexts.length).toBeGreaterThan(0);

    const spoken = await session.speakVerbatim("Approve deleting note?", "en");
    expect(spoken.text).toBe("Approve deleting note?");
    expect(spoken.durationMs).toBeGreaterThan(0);
    // The daemon tells its own words from the engine's reply by this mark, and plays only them
    // while a reply is withheld.
    expect(events.some((event) => event.type === "audio_out" && event.verbatim === true)).toBe(
      true,
    );
    if (target.expectedPlaybackAlignment) {
      expect(events).toContainEqual(
        expect.objectContaining({ type: "playback_mark", offsetMs: 42 }),
      );
    }

    await session.interrupt("barge_in");
    await expect.poll(() => engine.interruptCount).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "interrupted", reason: "barge_in" }),
    );

    // Credentials remained strictly on host->local engine wire across both testExchange and session.
    const expectedSecret =
      target.name === "openai-realtime" ? "Bearer host-secret-oa-123" : "host-secret-pcm-456";
    expect([...engine.receivedAuthHeaders, ...engine.receivedHelloKeys]).toEqual([
      expectedSecret,
      expectedSecret,
    ]);

    unsubscribe();
    await session.close();
  });
});

describe("voice provider policy & error normalization", () => {
  it("refuses non-loopback or credentialed endpoints on the host without connecting", () => {
    for (const config of [
      {
        id: "openai-realtime",
        label: "Remote OpenAI",
        kind: "openai-realtime" as const,
        endpointUrl: "ws://example.com:8080/ws",
      },
      {
        id: "local-pcm",
        label: "Credentialed Local",
        kind: "local-pcm" as const,
        endpointUrl: "ws://user:pass@127.0.0.1:8080/ws",
      },
    ] satisfies VoiceProviderConfig[]) {
      const adapter =
        config.kind === "openai-realtime"
          ? createOpenAiRealtimeVoiceAdapter(config)
          : createLocalPcmVoiceAdapter(config);
      expect(adapter.availability().available).toBe(false);
      expect(adapter.availability().reason).toMatch(/loopback/i);
    }
  });

  it("plays the classic engine's synthesized speech into the call", async () => {
    const engine = await startFakeOpenAiRealtimeServer();
    closers.push(() => engine.close());
    const pcm = Buffer.alloc(22_050 * 2 * 0.5, 7);
    const tts = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(pcm16ToWav(pcm, 22_050));
    });
    tts.listen(0, "127.0.0.1");
    await once(tts, "listening");
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          tts.close(() => {
            resolve();
          });
        }),
    );
    const classic = createClassicAsrTtsVoiceAdapter({
      id: "classic-asr-tts",
      label: "Classic ASR + TTS",
      kind: "classic-asr-tts",
      endpointUrl: engine.url,
      synthesisUrl: `http://127.0.0.1:${String((tts.address() as AddressInfo).port)}/v1/audio/speech`,
    });
    const session = await classic.openSession({
      sessionId: "classic-speech",
      language: "en",
      agentId: "main",
      agentName: "Alfred",
    });
    const events: NormalizedVoiceEvent[] = [];
    session.onEvent((event) => events.push(event));

    const spoken = await session.speakVerbatim("I've asked Alfred.", "en");

    const audio = events.flatMap((event) => (event.type === "audio_out" ? [event] : []));
    expect(audio.length).toBeGreaterThan(0);
    expect(audio.every((event) => event.sampleRateHz === 22_050)).toBe(true);
    expect(
      Buffer.concat(audio.map((event) => Buffer.from(event.pcm16Base64, "base64"))).equals(pcm),
    ).toBe(true);
    expect(spoken.durationMs).toBe(500);
    await session.close("done");
  });

  it("explains unsupported capabilities and refuses invoking them explicitly", async () => {
    const engine = await startFakeLocalPcmServer();
    closers.push(() => engine.close());
    const classic = createClassicAsrTtsVoiceAdapter({
      id: "classic-asr-tts",
      label: "Classic ASR + TTS",
      kind: "classic-asr-tts",
      endpointUrl: engine.url,
      synthesisUrl: "http://127.0.0.1:59999/v1/audio/speech",
    });
    const caps = classic.capabilities();
    expect(caps.fullDuplex).toBe(false);
    expect(caps.bargeIn).toBe(false);
    expect(caps.unsupportedNotes.map((n) => n.capability)).toEqual(
      expect.arrayContaining(["fullDuplex", "bargeIn", "playbackAlignment", "contextRefresh"]),
    );

    const openAiWithoutContext = createOpenAiRealtimeVoiceAdapter({
      id: "oa-limited",
      label: "OpenAI Limited",
      kind: "openai-realtime",
      endpointUrl: await (async () => {
        const oa = await startFakeOpenAiRealtimeServer();
        closers.push(() => oa.close());
        return oa.url;
      })(),
      capabilities: { contextRefresh: false },
    });
    const session = await openAiWithoutContext.openSession({
      sessionId: "cap-check",
      language: "en",
      agentId: "main",
      agentName: "Alfred",
    });
    const events: NormalizedVoiceEvent[] = [];
    session.onEvent((event) => events.push(event));
    await expect(
      session.updateContext({ agentId: "main", agentName: "Alfred" }),
    ).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: "unsupported_capability",
        capability: "contextRefresh",
      }),
    );
    await session.close();
  });

  it("reports unset or crashed endpoints without buffering or silent cloud fallback", async () => {
    const unset = createLocalPcmVoiceAdapter({
      id: "unset-pcm",
      label: "Unset PCM",
      kind: "local-pcm",
    });
    expect(unset.configured).toBe(false);
    const unsetTest = await unset.testExchange({
      prompt: "Hello",
      language: "en",
      fallbackAvailable: true,
      fallbackProviderId: "classic-asr-tts",
    });
    expect(unsetTest.ok).toBe(false);
    expect(unsetTest.fallbackAvailable).toBe(true);
    expect(unsetTest.fallbackProviderId).toBe("classic-asr-tts");
    expect(unsetTest.error).toMatch(/unset/i);

    const flakyEngine = await startFakeOpenAiRealtimeServer({ dropAfterReady: true });
    closers.push(() => flakyEngine.close());
    const flaky = createOpenAiRealtimeVoiceAdapter({
      id: "flaky-oa",
      label: "Flaky OpenAI",
      kind: "openai-realtime",
      endpointUrl: flakyEngine.url,
    });
    const session = await flaky.openSession({
      sessionId: "mid-call-drop",
      language: "en",
      agentId: "main",
      agentName: "Alfred",
    });
    const events: NormalizedVoiceEvent[] = [];
    session.onEvent((event) => events.push(event));
    session.sendAudio(Buffer.from([1, 2, 3, 4]));
    await expect
      .poll(() => events)
      .toContainEqual(expect.objectContaining({ type: "error", code: "session_closed" }));
    expect(() => {
      session.sendAudio(Buffer.from([1, 2]));
    }).toThrow(/closed/i);
  });

  it("opens a call on an engine that waits for the client to speak first and fixes its model at connection", async () => {
    const engine = await startFakeOpenAiRealtimeServer({ sophonHandshake: true });
    closers.push(() => engine.close());
    const adapter = createOpenAiRealtimeVoiceAdapter({
      id: "sophon-like",
      label: "Sophon-like",
      kind: "openai-realtime",
      endpointUrl: engine.url,
      model: "synthetic-realtime",
    });
    const session = await adapter.openSession({
      sessionId: "sophon-handshake",
      language: "it",
      agentId: "main",
      agentName: "Alfred",
    });
    const events: NormalizedVoiceEvent[] = [];
    session.onEvent((event) => events.push(event));
    session.sendAudio(Buffer.from([1, 2, 3, 4]));
    await expect.poll(() => engine.receivedBinaryPcm.length).toBe(1);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    await session.close("done");
  });
});
