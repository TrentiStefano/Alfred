import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  VoiceProviderTestResultSchema,
  VoiceProvidersStateSchema,
} from "@alfred/protocol";
import {
  OWNER_ID,
  createStubAgentRuntime,
  delegatedThreadId,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

function silentWav(): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt32LE(32_000, 28);
  header.write("data", 36);
  header.writeUInt32LE(32_000, 40);
  return Buffer.concat([header, Buffer.alloc(32_000)]);
}

async function startFakeLocalPcmWs(): Promise<{ url: string; close(): Promise<void> }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const port = (wss.address() as AddressInfo).port;
  wss.on("connection", (ws) => {
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
      if (msg.op === "hello") {
        ws.send(JSON.stringify({ event: "hello_ack" }));
      } else if (msg.op === "commit") {
        ws.send(JSON.stringify({ event: "asr_final", text: "Local PCM hello", language: "en" }));
      } else if (msg.op === "speak_verbatim") {
        const text = typeof msg.text === "string" ? msg.text : "Ready";
        ws.send(
          JSON.stringify({
            event: "tts_chunk",
            pcm16Base64: Buffer.alloc(800, 1).toString("base64"),
            sampleRateHz: 16_000,
            text,
          }),
        );
        ws.send(JSON.stringify({ event: "tts_done", text }));
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${String(port)}/pcm`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };
}

async function startFakeOpenAiWs(): Promise<{ url: string; close(): Promise<void> }> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const port = (wss.address() as AddressInfo).port;
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "session.created" }));
    ws.on("message", (raw) => {
      const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
      if (msg.type === "session.update") {
        ws.send(JSON.stringify({ type: "session.updated" }));
      } else if (msg.type === "response.create") {
        const response = (msg.response ?? {}) as { metadata?: { text?: string } };
        const text = response.metadata?.text ?? "OpenAI Realtime hello";
        ws.send(JSON.stringify({ type: "response.audio_transcript.delta", delta: text }));
        ws.send(
          JSON.stringify({
            type: "response.audio.delta",
            delta: Buffer.alloc(800, 2).toString("base64"),
            sample_rate: 24_000,
          }),
        );
        ws.send(JSON.stringify({ type: "response.done" }));
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${String(port)}/realtime`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };
}

async function startFakeClassicServices(): Promise<{
  recognitionUrl: string;
  synthesisUrl: string;
  close(): Promise<void>;
}> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  const wssPort = (wss.address() as AddressInfo).port;
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "session.created" }));
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
      if (msg.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
      if (msg.type === "input_audio_buffer.commit") {
        ws.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: "Editable draft text",
            language: "en",
          }),
        );
        ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
      }
    });
  });
  const tts: Server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "audio/wav" });
    res.end(silentWav());
  });
  tts.listen(0, "127.0.0.1");
  await once(tts, "listening");
  const ttsPort = (tts.address() as AddressInfo).port;
  return {
    recognitionUrl: `ws://127.0.0.1:${String(wssPort)}/asr`,
    synthesisUrl: `http://127.0.0.1:${String(ttsPort)}/speech`,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
      await new Promise<void>((resolve) => {
        tts.close(() => {
          resolve();
        });
      });
    },
  };
}

describe("voice provider HTTP, auth, pinning, fallback, and Thread guards", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let dataDir: string | undefined;

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

  async function signIn(port: number, username: string, password: string) {
    const res = await fetch(`http://127.0.0.1:${String(port)}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    return ProfileSessionSchema.parse(await res.json());
  }

  it("enforces auth and Owner control, hides host credentials/URLs, switches/rolls back across restarts, and pins active calls", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-vp-http-"));
    const localPcm = await startFakeLocalPcmWs();
    const openAi = await startFakeOpenAiWs();
    const classic = await startFakeClassicServices();
    cleanups.push(
      () => localPcm.close(),
      () => openAi.close(),
      () => classic.close(),
    );

    const profiles1 = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    await profiles1.store.bootstrap("owner", "owner-voice-pass-123");
    const initOwner = await profiles1.store.signIn("owner", "owner-voice-pass-123");
    if (initOwner === undefined) throw new Error("Missing owner sign-in");
    await profiles1.store.create(initOwner.token, "alice", "alice-voice-pass-123");

    const voiceProvidersConfig = {
      configs: [
        {
          id: "openai-realtime",
          label: "OpenAI Realtime (Local)",
          kind: "openai-realtime" as const,
          endpointUrl: openAi.url,
          model: "oa-rt-local",
          voice: "alloy",
          apiKey: "super-secret-host-key",
        },
        {
          id: "local-pcm",
          label: "Local PCM Realtime",
          kind: "local-pcm" as const,
          endpointUrl: localPcm.url,
          model: "sophon-4b",
          voice: "warm",
          apiKey: "another-secret-host-key",
        },
        {
          id: "classic-asr-tts",
          label: "Classic ASR + TTS",
          kind: "classic-asr-tts" as const,
          endpointUrl: classic.recognitionUrl,
          synthesisUrl: classic.synthesisUrl,
          isFallback: true,
        },
      ],
      defaultProviderId: "openai-realtime",
    };

    const daemon1: DaemonServer = await startDaemonServer({
      profiles: profiles1,
      voice: { recognitionUrl: classic.recognitionUrl, synthesisUrl: classic.synthesisUrl },
      voiceProviders: voiceProvidersConfig,
    });
    cleanups.push(() => daemon1.close());
    const origin1 = `http://127.0.0.1:${String(daemon1.port)}`;

    // 1. Unauthenticated access rejected.
    expect((await fetch(`${origin1}/voice/providers`)).status).toBe(401);
    expect(
      (
        await fetch(`${origin1}/voice/providers/select`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ providerId: "local-pcm" }),
        })
      ).status,
    ).toBe(401);

    const owner = await signIn(daemon1.port, "owner", "owner-voice-pass-123");
    const aliceTemporary = await signIn(daemon1.port, "alice", "alice-voice-pass-123");
    const alicePermanent = await profiles1.store.changePassword(
      aliceTemporary.token,
      "alice-voice-perm-456",
    );
    if (alicePermanent === undefined) throw new Error("Failed to promote permanent member");
    const alice = alicePermanent;

    // 2. Non-Owner can view sanitized providers (no secrets/URLs) but cannot switch/rollback/test.
    const aliceListRes = await fetch(`${origin1}/voice/providers`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(aliceListRes.status).toBe(200);
    const aliceBody = await aliceListRes.text();
    expect(aliceBody).not.toContain("super-secret-host-key");
    expect(aliceBody).not.toContain("another-secret-host-key");
    expect(aliceBody).not.toContain("127.0.0.1");
    expect(VoiceProvidersStateSchema.parse(JSON.parse(aliceBody)).canManage).toBe(false);

    expect(
      (
        await fetch(`${origin1}/voice/providers/select`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${alice.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ providerId: "local-pcm" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin1}/voice/providers/test`, {
          method: "POST",
          headers: { authorization: `Bearer ${alice.token}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);

    // 3. Owner runs live call pinned on openai-realtime; switching to local-pcm mid-call
    // keeps the active call pinned and marks selectionAppliesImmediately: false.
    const call = new WebSocket(`ws://127.0.0.1:${String(daemon1.port)}/voice/realtime`);
    const callFrames: Record<string, unknown>[] = [];
    call.on("message", (d) => callFrames.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    await once(call, "open");
    call.send(JSON.stringify({ type: "start", token: owner.token, language: "en" }));
    await expect
      .poll(() => callFrames)
      .toContainEqual(expect.objectContaining({ type: "ready", providerId: "openai-realtime" }));

    const selectRes = await fetch(`${origin1}/voice/providers/select`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providerId: "local-pcm" }),
    });
    expect(selectRes.status).toBe(200);
    const midCallState = VoiceProvidersStateSchema.parse(await selectRes.json());
    expect(midCallState.selectedProviderId).toBe("local-pcm");
    expect(midCallState.activeSessionProviderId).toBe("openai-realtime");
    expect(midCallState.activeSessionCount).toBe(1);
    expect(midCallState.selectionAppliesImmediately).toBe(false);

    // End first call -> next call picks up local-pcm.
    call.send(JSON.stringify({ type: "stop" }));
    await once(call, "close");

    const call2 = new WebSocket(`ws://127.0.0.1:${String(daemon1.port)}/voice/realtime`);
    const call2Frames: Record<string, unknown>[] = [];
    call2.on("message", (d) => call2Frames.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    await once(call2, "open");
    call2.send(JSON.stringify({ type: "start", token: owner.token, language: "en" }));
    await expect
      .poll(() => call2Frames)
      .toContainEqual(expect.objectContaining({ type: "ready", providerId: "local-pcm" }));
    call2.close();
    await once(call2, "close");

    // 4. Owner runs Test Exchange on local-pcm and rolls back.
    const testRes = await fetch(`${origin1}/voice/providers/test`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providerId: "local-pcm", language: "it", prompt: "Ciao prova" }),
    });
    expect(testRes.status).toBe(200);
    const parsedTest = VoiceProviderTestResultSchema.parse(await testRes.json());
    expect(parsedTest.ok).toBe(true);
    expect(parsedTest.audioBase64).not.toBeNull();
    expect(parsedTest.unsupportedCapabilities).toEqual(
      expect.arrayContaining([expect.objectContaining({ capability: "playbackAlignment" })]),
    );

    // Rollback to openai-realtime, then verify selection survives daemon restart -> reselect local-pcm first.
    await fetch(`${origin1}/voice/providers/select`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
      body: JSON.stringify({ providerId: "local-pcm" }),
    });
    await daemon1.close();
    cleanups.pop();

    const profiles2 = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    const daemon2: DaemonServer = await startDaemonServer({
      profiles: profiles2,
      voice: { recognitionUrl: classic.recognitionUrl, synthesisUrl: classic.synthesisUrl },
      voiceProviders: voiceProvidersConfig,
    });
    cleanups.push(() => daemon2.close());
    const owner2 = await signIn(daemon2.port, "owner", "owner-voice-pass-123");
    const afterRestart = VoiceProvidersStateSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon2.port)}/voice/providers`, {
          headers: { authorization: `Bearer ${owner2.token}` },
        })
      ).json(),
    );
    expect(afterRestart.selectedProviderId).toBe("local-pcm");
    expect(afterRestart.previousProviderId).toBe("openai-realtime");

    const rolledBack = VoiceProvidersStateSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon2.port)}/voice/providers/rollback`, {
          method: "POST",
          headers: { authorization: `Bearer ${owner2.token}` },
        })
      ).json(),
    );
    expect(rolledBack.selectedProviderId).toBe("openai-realtime");

    // 5. Editable Dictation on `/voice` stays untouched.
    const dictation = new WebSocket(`ws://127.0.0.1:${String(daemon2.port)}/voice`);
    const dictFrames: unknown[] = [];
    dictation.on("message", (d) => dictFrames.push(JSON.parse(rawText(d))));
    await once(dictation, "open");
    dictation.send(
      JSON.stringify({ type: "start", token: owner2.token, language: "en", mode: "dictation" }),
    );
    await expect.poll(() => dictFrames).toContainEqual({ type: "ready" });
    dictation.send(Buffer.from([0, 0, 0, 0]));
    dictation.send(JSON.stringify({ type: "stop" }));
    await expect
      .poll(() => dictFrames)
      .toContainEqual({ type: "final", text: "Editable draft text" });

    // 6. Trigger & Delegated Threads are read-only: Voice mode rejected cleanly.
    const delegatedId = delegatedThreadId("sub-1", DEFAULT_MAIN_THREAD_ID);
    const createdTrigger = profiles2.store.triggers.create(
      OWNER_ID,
      {
        agentId: "main",
        name: "Daily",
        schedule: { kind: "daily", time: "08:00" },
        instructions: "Run daily",
      },
      Date.now(),
    );
    for (const roThreadId of [delegatedId, createdTrigger.threadId]) {
      const roCall = new WebSocket(`ws://127.0.0.1:${String(daemon2.port)}/voice/realtime`);
      const roFrames: Record<string, unknown>[] = [];
      roCall.on("message", (d) => roFrames.push(JSON.parse(rawText(d)) as Record<string, unknown>));
      await once(roCall, "open");
      roCall.send(
        JSON.stringify({
          type: "start",
          token: owner2.token,
          language: "en",
          threadId: roThreadId,
        }),
      );
      await expect
        .poll(() => roFrames.find((frame) => frame.type === "error"))
        .toMatchObject({ type: "error", code: "unauthorized" });
      expect(roFrames[0]?.message).toMatch(/read-only/i);
      roCall.terminate();
    }
  });

  it("reports unavailable or unset providers with explicit fallback and preserves Agent/Thread state", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-vp-fallback-"));
    const classic = await startFakeClassicServices();
    cleanups.push(() => classic.close());
    const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    await profiles.store.bootstrap("owner", "owner-voice-pass-123");

    const daemon: DaemonServer = await startDaemonServer({
      profiles,
      voice: { recognitionUrl: classic.recognitionUrl, synthesisUrl: classic.synthesisUrl },
      voiceProviders: {
        configs: [
          {
            id: "unset-realtime",
            label: "Unset Realtime",
            kind: "local-pcm",
          },
          {
            id: "classic-asr-tts",
            label: "Classic ASR + TTS",
            kind: "classic-asr-tts",
            endpointUrl: classic.recognitionUrl,
            synthesisUrl: classic.synthesisUrl,
            isFallback: true,
          },
        ],
        defaultProviderId: "unset-realtime",
      },
    });
    cleanups.push(() => daemon.close());

    const owner = await signIn(daemon.port, "owner", "owner-voice-pass-123");
    const call = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice/realtime`);
    const frames: Record<string, unknown>[] = [];
    call.on("message", (d) => frames.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    await once(call, "open");
    call.send(JSON.stringify({ type: "start", token: owner.token, language: "en" }));
    await expect
      .poll(() => frames)
      .toContainEqual(
        expect.objectContaining({
          type: "error",
          code: "unset",
          fallbackAvailable: true,
          fallbackProviderId: "classic-asr-tts",
        }),
      );
    call.terminate();
  });
});
