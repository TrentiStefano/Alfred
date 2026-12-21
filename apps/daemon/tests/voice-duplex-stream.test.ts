import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { ProfileSessionSchema, type NormalizedVoiceEvent } from "@alfred/protocol";
import {
  buildCapabilities,
  createStubAgentRuntime,
  createVoiceDuplexController,
  negotiateDuplexStream,
  openProfileRuntimes,
  pcm16Rms,
  resamplePcm16Mono,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

function tonePcm16(samples: number, amplitude: number): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = i % 2 === 0 ? amplitude : -amplitude;
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

describe("VoiceDuplexController & stream negotiation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("negotiates PCM16 formats, resamples sample rates, and bounds jitter buffering", async () => {
    vi.useFakeTimers();
    const caps = buildCapabilities({
      pcmFormat: { encoding: "pcm16", sampleRateHz: 24_000, channels: 1, frameMs: 20 },
    });
    const negotiation = negotiateDuplexStream({
      requestedInputFormat: { sampleRateHz: 16_000, frameMs: 20 },
      providerCapabilities: caps,
      clientAec: true,
      jitterBufferMs: 40,
    });
    expect(negotiation.inputFormat.sampleRateHz).toBe(16_000);
    expect(negotiation.outputFormat.sampleRateHz).toBe(24_000);
    expect(negotiation.jitterBufferMs).toBe(40);

    // Resampling 320 samples (20ms at 16kHz) -> 480 samples (20ms at 24kHz).
    const resampled = resamplePcm16Mono(tonePcm16(320, 4000), 16_000, 24_000);
    expect(resampled.length).toBe(480 * 2);

    const upstream: Buffer[] = [];
    const downstream: NormalizedVoiceEvent[] = [];
    const duplex = createVoiceDuplexController({
      negotiation,
      bargeInSupported: true,
      sendUpstream: (pcm) => {
        upstream.push(pcm);
      },
      interruptUpstream: () => undefined,
      emitDownstream: (event) => {
        downstream.push(event);
      },
    });

    // Inbound 16kHz frame resampled to 24kHz cleanly.
    duplex.pushInbound(tonePcm16(320, 3000));
    expect(upstream[0]?.length).toBe(480 * 2);

    // First outbound frame waits up to jitterBufferMs (40ms) for smoothing, then flushes.
    duplex.handleProviderEvent({
      type: "audio_out",
      pcm16Base64: tonePcm16(480, 2000).toString("base64"),
      sampleRateHz: 24_000,
    });
    expect(downstream).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(45);
    expect(downstream).toHaveLength(1);
    expect(downstream[0]).toMatchObject({ type: "audio_out", playbackEpoch: 0, sequence: 0 });
    duplex.close();
  });

  it("drops oldest inbound frames under backpressure instead of unbounded buffering", () => {
    const caps = buildCapabilities({
      pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
    });
    const negotiation = negotiateDuplexStream({
      providerCapabilities: caps,
      maxInboundQueueFrames: 3,
      jitterBufferMs: 0,
    });
    let congested = true;
    const sent: Buffer[] = [];
    const duplex = createVoiceDuplexController({
      negotiation,
      bargeInSupported: true,
      canSendUpstream: () => !congested,
      sendUpstream: (pcm) => {
        sent.push(pcm);
      },
      interruptUpstream: () => undefined,
      emitDownstream: () => undefined,
    });

    for (let amp = 1000; amp <= 5000; amp += 1000) {
      duplex.pushInbound(tonePcm16(160, amp));
    }
    expect(sent).toHaveLength(0);
    expect(duplex.telemetry().droppedInboundFrames).toBe(2);

    congested = false;
    duplex.drainUpstream();
    expect(sent.map((chunk) => Math.round(pcm16Rms(chunk)))).toEqual([3000, 4000, 5000]);
    duplex.close();
  });

  it("suppresses speaker echo without feedback loops, flushes on barge-in, preserves interrupting speech, and ignores late frames", () => {
    vi.useFakeTimers();
    const caps = buildCapabilities({
      pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
    });
    const negotiation = negotiateDuplexStream({
      providerCapabilities: caps,
      clientAec: false,
      bargeInRmsThreshold: 1800,
      jitterBufferMs: 0,
    });
    const upstream: Buffer[] = [];
    const upstreamInterrupts: string[] = [];
    const downstream: NormalizedVoiceEvent[] = [];
    const duplex = createVoiceDuplexController({
      negotiation,
      bargeInSupported: true,
      sendUpstream: (pcm) => {
        upstream.push(pcm);
      },
      interruptUpstream: (reason) => {
        upstreamInterrupts.push(reason);
      },
      emitDownstream: (event) => {
        downstream.push(event);
      },
    });

    // Alfred plays speech at RMS ~2000.
    duplex.handleProviderEvent({
      type: "audio_out",
      pcm16Base64: tonePcm16(160, 2000).toString("base64"),
      sampleRateHz: 16_000,
    });
    expect(downstream.filter((e) => e.type === "audio_out")).toHaveLength(1);

    // Weak echo bleed (RMS 900 < floor) must be suppressed so Alfred never answers himself.
    duplex.pushInbound(tonePcm16(160, 900));
    expect(upstream).toHaveLength(0);
    expect(upstreamInterrupts).toHaveLength(0);
    expect(duplex.telemetry().suppressedEchoFrames).toBe(1);

    // Strong user interrupting speech (RMS 5000) triggers barge-in immediately AND is forwarded.
    duplex.pushInbound(tonePcm16(160, 5000));
    expect(upstreamInterrupts).toEqual(["barge_in"]);
    expect(downstream).toContainEqual({ type: "flush", playbackEpoch: 1, reason: "barge_in" });
    expect(downstream).toContainEqual({
      type: "interrupted",
      reason: "barge_in",
      playbackEpoch: 1,
      preservedSpeech: true,
    });
    expect(upstream).toHaveLength(1);
    expect(Math.round(pcm16Rms(upstream[0] ?? Buffer.alloc(0)))).toBe(5000);

    // Late provider audio frame arriving within post-barge-in window is dropped cleanly.
    duplex.handleProviderEvent({
      type: "audio_out",
      pcm16Base64: tonePcm16(160, 1500).toString("base64"),
      sampleRateHz: 16_000,
    });
    expect(downstream.filter((e) => e.type === "audio_out")).toHaveLength(1);
    expect(duplex.telemetry().ignoredLateOutboundFrames).toBe(1);

    // New turn opens cleanly after late suppression window or transcript_final.
    duplex.handleProviderEvent({ type: "transcript_final", text: "Stop that and check tomorrow" });
    duplex.handleProviderEvent({
      type: "audio_out",
      pcm16Base64: tonePcm16(160, 1500).toString("base64"),
      sampleRateHz: 16_000,
    });
    expect(downstream.filter((e) => e.type === "audio_out")).toHaveLength(2);
    duplex.close();
  });

  it("discards buffered audio on mute and safety stop and never replays stale chunks after deliberate resume", () => {
    const caps = buildCapabilities({
      pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
    });
    const negotiation = negotiateDuplexStream({
      providerCapabilities: caps,
      maxInboundQueueFrames: 8,
      jitterBufferMs: 40,
    });
    let congested = true;
    const upstream: Buffer[] = [];
    const downstream: NormalizedVoiceEvent[] = [];
    const duplex = createVoiceDuplexController({
      negotiation,
      bargeInSupported: true,
      canSendUpstream: () => !congested,
      sendUpstream: (pcm) => {
        upstream.push(pcm);
      },
      interruptUpstream: () => undefined,
      emitDownstream: (event) => {
        downstream.push(event);
      },
    });

    // Queue some frames while congested, plus outbound frame in jitter queue, then trigger route_lost.
    duplex.pushInbound(tonePcm16(160, 2500));
    duplex.handleProviderEvent({
      type: "audio_out",
      pcm16Base64: tonePcm16(160, 2000).toString("base64"),
      sampleRateHz: 16_000,
    });
    duplex.safetyStop("route_lost");
    expect(downstream).toContainEqual({
      type: "safety_stop",
      reason: "route_lost",
      discardedInboundFrames: 1,
      discardedOutboundFrames: 1,
    });

    // Audio arriving while safety-paused is discarded.
    duplex.pushInbound(tonePcm16(160, 3000));
    congested = false;
    duplex.drainUpstream();
    expect(upstream).toHaveLength(0);

    // Deliberate resume re-enables capture cleanly with zero replayed stale frames.
    duplex.resume();
    duplex.drainUpstream();
    expect(upstream).toHaveLength(0);
    duplex.pushInbound(tonePcm16(160, 3500));
    expect(upstream).toHaveLength(1);
    expect(Math.round(pcm16Rms(upstream[0] ?? Buffer.alloc(0)))).toBe(3500);
    duplex.close();
  });
});

describe("WS /voice/realtime full-duplex integration", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let dataDir: string | undefined;

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

  it("negotiates duplex streams, stops provider playback on speech barge-in, and discards buffers on safety_stop", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-duplex-ws-"));
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const wsPort = (wss.address() as AddressInfo).port;
    const receivedCancelReasons: string[] = [];
    const forwardedAudioAmps: number[] = [];

    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "session.created" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
        if (msg.type === "session.update") {
          ws.send(JSON.stringify({ type: "session.updated" }));
        } else if (msg.type === "input_audio_buffer.commit") {
          ws.send(
            JSON.stringify({
              type: "response.audio.delta",
              delta: tonePcm16(160, 2000).toString("base64"),
              sample_rate: 16_000,
            }),
          );
        } else if (msg.type === "input_audio_buffer.append" && typeof msg.audio === "string") {
          forwardedAudioAmps.push(Math.round(pcm16Rms(Buffer.from(msg.audio, "base64"))));
        } else if (msg.type === "response.cancel") {
          receivedCancelReasons.push(typeof msg.reason === "string" ? msg.reason : "cancel");
        }
      });
    });
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    });

    const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    await profiles.store.bootstrap("owner", "duplex-owner-pass-123");
    const daemon: DaemonServer = await startDaemonServer({
      profiles,
      voiceProviders: {
        configs: [
          {
            id: "openai-realtime",
            label: "Local Realtime",
            kind: "openai-realtime",
            endpointUrl: `ws://127.0.0.1:${String(wsPort)}/realtime`,
            capabilities: {
              pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
            },
          },
        ],
        defaultProviderId: "openai-realtime",
      },
    });
    cleanups.push(() => daemon.close());

    const status = (await (
      await fetch(`http://127.0.0.1:${String(daemon.port)}/voice/status`)
    ).json()) as {
      realtime?: boolean;
      conversation?: boolean;
    };
    expect(status.realtime).toBe(true);
    expect(status.conversation).toBe(true);

    const login = ProfileSessionSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon.port)}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: "duplex-owner-pass-123" }),
        })
      ).json(),
    );

    const call = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice/realtime`);
    const clientEvents: Record<string, unknown>[] = [];
    call.on("message", (d) => clientEvents.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    await once(call, "open");
    call.send(
      JSON.stringify({
        type: "start",
        token: login.token,
        language: "en",
        sampleRateHz: 16_000,
        frameMs: 20,
        clientAec: false,
        jitterBufferMs: 0,
      }),
    );

    await expect
      .poll(() => clientEvents.find((e) => e.type === "ready"))
      .toMatchObject({
        type: "ready",
        playbackEpoch: 0,
      });
    const readyEvent = clientEvents.find((e) => e.type === "ready");
    expect(
      (readyEvent?.negotiation as { inputFormat?: { sampleRateHz?: number } } | undefined)
        ?.inputFormat?.sampleRateHz,
    ).toBe(16_000);
    call.send(JSON.stringify({ type: "commit" }));
    await expect.poll(() => clientEvents.filter((e) => e.type === "audio_out")).toHaveLength(1);

    // Send strong user barge-in audio frame -> flushes client, interrupts upstream, preserves speech.
    call.send(tonePcm16(160, 4500), { binary: true });
    await expect
      .poll(() => clientEvents)
      .toContainEqual({
        type: "flush",
        playbackEpoch: 1,
        reason: "barge_in",
      });
    await expect.poll(() => receivedCancelReasons).toEqual(["barge_in"]);
    await expect.poll(() => forwardedAudioAmps).toContain(4500);

    // Safety stop pauses capture & drops frames arriving while safety-paused.
    call.send(JSON.stringify({ type: "safety_stop", reason: "route_lost" }));
    await expect
      .poll(() => clientEvents)
      .toContainEqual(expect.objectContaining({ type: "safety_stop", reason: "route_lost" }));
    call.send(tonePcm16(160, 6200), { binary: true });
    call.send(JSON.stringify({ type: "resume" }));
    call.send(tonePcm16(160, 3100), { binary: true });
    await expect.poll(() => forwardedAudioAmps).toContain(3100);
    expect(forwardedAudioAmps).not.toContain(6200);

    call.terminate();
  });
});

describe("WS /voice/realtime when the voice engine fails mid-call", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let dataDir: string | undefined;

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

  it("ends the call with a retryable error, offers the local fallback, and never reconnects by itself", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-duplex-drop-"));
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const wsPort = (wss.address() as AddressInfo).port;
    let engineConnections = 0;
    wss.on("connection", (ws) => {
      engineConnections += 1;
      ws.send(JSON.stringify({ type: "session.created" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
        if (msg.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
        // The engine dies on the first audio it hears.
        if (msg.type === "input_audio_buffer.append") ws.terminate();
      });
    });
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    });

    const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    await profiles.store.bootstrap("owner", "duplex-owner-pass-123");
    const daemon: DaemonServer = await startDaemonServer({
      profiles,
      voiceProviders: {
        configs: [
          {
            id: "openai-realtime",
            label: "Local Realtime",
            kind: "openai-realtime",
            endpointUrl: `ws://127.0.0.1:${String(wsPort)}/realtime`,
            capabilities: {
              pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
            },
          },
        ],
        defaultProviderId: "openai-realtime",
      },
    });
    cleanups.push(() => daemon.close());
    const login = ProfileSessionSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon.port)}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: "duplex-owner-pass-123" }),
        })
      ).json(),
    );

    const call = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice/realtime`);
    const clientEvents: Record<string, unknown>[] = [];
    let closed = false;
    call.on("message", (d) => clientEvents.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    call.on("close", () => {
      closed = true;
    });
    await once(call, "open");
    call.send(
      JSON.stringify({
        type: "start",
        token: login.token,
        language: "en",
        sampleRateHz: 16_000,
        frameMs: 20,
        clientAec: false,
        jitterBufferMs: 0,
      }),
    );
    await expect.poll(() => clientEvents.some((e) => e.type === "ready")).toBe(true);
    call.send(tonePcm16(160, 4500), { binary: true });

    await expect.poll(() => closed).toBe(true);
    const failure = clientEvents.find((e) => e.type === "error");
    expect(failure).toMatchObject({ code: "session_closed", retryable: true });
    expect(typeof failure?.fallbackAvailable).toBe("boolean");
    // The daemon leaves the retry to the Profile: one engine session, and the audio it was
    // sent is not replayed to a new one.
    expect(engineConnections).toBe(1);
  });

  it("ends a call whose sign-in expired, with nothing to retry until the Profile signs in", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-duplex-expired-"));
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const wsPort = (wss.address() as AddressInfo).port;
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "session.created" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
        if (msg.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
      });
    });
    cleanups.push(async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    });
    const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    await profiles.store.bootstrap("owner", "duplex-owner-pass-123");
    const daemon: DaemonServer = await startDaemonServer({
      profiles,
      voiceProviders: {
        configs: [
          {
            id: "openai-realtime",
            label: "Local Realtime",
            kind: "openai-realtime",
            endpointUrl: `ws://127.0.0.1:${String(wsPort)}/realtime`,
            capabilities: {
              pcmFormat: { encoding: "pcm16", sampleRateHz: 16_000, channels: 1, frameMs: 20 },
            },
          },
        ],
        defaultProviderId: "openai-realtime",
      },
    });
    cleanups.push(() => daemon.close());
    const origin = `http://127.0.0.1:${String(daemon.port)}`;
    const login = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: "duplex-owner-pass-123" }),
        })
      ).json(),
    );
    const call = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice/realtime`);
    const clientEvents: Record<string, unknown>[] = [];
    let closed = false;
    call.on("message", (d) => clientEvents.push(JSON.parse(rawText(d)) as Record<string, unknown>));
    call.on("close", () => {
      closed = true;
    });
    await once(call, "open");
    call.send(
      JSON.stringify({
        type: "start",
        token: login.token,
        language: "en",
        sampleRateHz: 16_000,
        frameMs: 20,
        clientAec: false,
        jitterBufferMs: 0,
      }),
    );
    await expect.poll(() => clientEvents.some((e) => e.type === "ready")).toBe(true);

    // Signing out on another device ends the session this call runs under.
    await fetch(`${origin}/auth/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${login.token}` },
    });

    await expect.poll(() => closed, { timeout: 3000 }).toBe(true);
    expect(clientEvents.find((e) => e.type === "error")).toMatchObject({
      code: "unauthorized",
      retryable: false,
    });
  });
});
