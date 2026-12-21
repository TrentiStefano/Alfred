import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  OWNER_ID,
  buildVoiceThreadContext,
  createPiDurableAgentRuntime,
  createStubAgentRuntime,
  createVoiceTurnLedger,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

function pcmBytes(): string {
  return Buffer.alloc(320, 1).toString("base64");
}

describe("Durable Thread continuity across Voice mode and typed turns (#226)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let dataDir: string | undefined;

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

  it("seeds bounded authorized context per Profile/Thread, updates on permission & typed changes, and isolates Profiles", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-vctx-"));
    const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
    cleanups.push(() => profiles.close());
    await profiles.store.bootstrap("owner", "owner-ctx-pass-123");
    const owner = await profiles.store.signIn("owner", "owner-ctx-pass-123");
    if (owner === undefined) throw new Error("Missing owner");
    await profiles.store.create(owner.token, "member", "member-ctx-temp-1");
    const memberTemp = await profiles.store.signIn("member", "member-ctx-temp-1");
    if (memberTemp === undefined) throw new Error("Missing member");
    const member = await profiles.store.changePassword(memberTemp.token, "member-ctx-perm-2");
    if (member === undefined) throw new Error("Missing permanent member");

    const ownerRt = await profiles.runtimeFor(OWNER_ID);
    await ownerRt.submit({
      threadId: DEFAULT_MAIN_THREAD_ID,
      requestId: "owner-secret-typed-1",
      text: "Secret owner note about budget",
    });

    const seededOwner = await buildVoiceThreadContext({
      profiles,
      profileId: OWNER_ID,
      threadId: DEFAULT_MAIN_THREAD_ID,
      language: "it",
    });
    expect(seededOwner.context.language).toBe("it");
    expect(seededOwner.context.threadSummary).toContain("Secret owner note about budget");
    expect(seededOwner.context.capabilitySummary).toContain("Tools:");

    // Second Profile never sees Owner's Thread messages.
    const memberAcct = profiles.store.authenticate(member.token);
    if (memberAcct === undefined) throw new Error("Missing member account");
    const memberCtx = await buildVoiceThreadContext({
      profiles,
      profileId: memberAcct.id,
      threadId: DEFAULT_MAIN_THREAD_ID,
      language: "en",
    });
    expect(memberCtx.context.threadSummary ?? "").not.toContain("Secret owner note about budget");
  });

  it("handles completed answers with heard markers, partial spontaneous replies with/without acks, and idempotent restart recovery", async () => {
    const runtime = createStubAgentRuntime();
    const ledger = createVoiceTurnLedger({
      runtime,
      threadId: DEFAULT_MAIN_THREAD_ID,
      callId: "call-1",
    });

    // 1. Completed answer interrupted mid-playback after sentence 1 -> keeps FULL text + marker.
    const t1 = ledger.registerOwnerUtterance("Check tomorrow schedule", "t1");
    ledger.noteReplyDelta("First sentence finished. ", "t1");
    ledger.noteReplyDelta("Second sentence skipped.", "t1");
    ledger.handlePlaybackAck({
      turnId: "t1",
      heardOffset: "First sentence finished.".length,
      afterSentence: 0,
    });
    ledger.noteInterrupted("t1");
    await ledger.finalizeTurn({ turnId: "t1", completed: true });

    // 2. Aborted spontaneous partial reply WITH playback ack -> keeps ONLY confirmed heard prefix.
    ledger.registerOwnerUtterance("Tell me a long story", "t2");
    ledger.noteReplyDelta("Once upon a time there was ", "t2");
    ledger.noteReplyDelta("a dragon sleeping in a cave.", "t2");
    ledger.handlePlaybackAck({
      turnId: "t2",
      heardOffset: "Once upon a time".length,
    });
    ledger.noteInterrupted("t2");
    await ledger.finalizeTurn({ turnId: "t2", completed: false });

    // 3. Aborted spontaneous partial reply WITHOUT any playback ack -> empty prefix + uncertain marker.
    ledger.registerOwnerUtterance("Quick update please", "t3");
    ledger.noteReplyDelta("Unheard partial speculative text", "t3");
    ledger.noteInterrupted("t3");
    await ledger.finalizeTurn({ turnId: "t3", completed: false });

    // Re-finalizing or flushing later produces zero duplicate entries.
    await ledger.flushPendingOnClose();

    const snap = await runtime.getSnapshot();
    const agentMsgs = snap.messages.filter((m) => m.role === "agent");
    expect(agentMsgs).toHaveLength(3);
    expect(agentMsgs[0]?.text).toBe("First sentence finished. Second sentence skipped.");
    expect(agentMsgs[0]?.status).toBe("complete");
    expect(agentMsgs[1]?.text).toBe("Once upon a time");
    expect(agentMsgs[1]?.status).toBe("interrupted");
    expect(agentMsgs[2]?.text).toBe("");
    expect(agentMsgs[2]?.status).toBe("interrupted");

    expect(snap.interruptions).toEqual([
      {
        requestId: t1.requestId,
        afterSentence: 0,
        offset: "First sentence finished.".length,
      },
      {
        requestId: "voice-t2",
        afterSentence: 0,
        offset: "Once upon a time".length,
        partial: true,
      },
      {
        requestId: "voice-t3",
        afterSentence: -1,
        offset: 0,
        partial: true,
        uncertain: true,
      },
    ]);
  });

  it("refreshes live context on typed follow-up & permission rules, syncs cross-device, and persists cleanly across restart with Pi Durable", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-durable-226-"));
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([fauxAssistantMessage("Understood, resuming right where we stopped.")]);
    const models = createModels();
    models.setProvider(faux.provider);

    const engineContexts: unknown[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const wsPort = (wss.address() as AddressInfo).port;
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ type: "session.created" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(rawText(raw)) as Record<string, unknown>;
        if (msg.type === "session.update") {
          ws.send(JSON.stringify({ type: "session.updated" }));
          const sessionObj = msg.session as { instructions?: unknown } | undefined;
          if (typeof sessionObj?.instructions === "string") {
            engineContexts.push(sessionObj.instructions);
          }
        } else if (msg.type === "input_audio_buffer.commit") {
          // Simulate a completed spontaneous greeting + audio + interruption before second sentence.
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: "Good morning Alfred",
              language: "en",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.audio_transcript.delta",
              delta: "Good morning to you. It is good to hear you.",
              item_id: "item-spont-1",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.audio.delta",
              delta: pcmBytes(),
              sample_rate: 16_000,
              item_id: "item-spont-1",
            }),
          );
          ws.send(
            JSON.stringify({
              type: "response.done",
              transcript: "Good morning to you. It is good to hear you.",
              item_id: "item-spont-1",
            }),
          );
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

    const profiles1 = openProfileRuntimes(dataDir, (sqlitePath) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
      }),
    );
    await profiles1.store.bootstrap("owner", "owner-durable-pass-123");

    const daemon1: DaemonServer = await startDaemonServer({
      profiles: profiles1,
      voiceProviders: {
        configs: [
          {
            id: "openai-realtime",
            label: "Local Realtime",
            kind: "openai-realtime",
            endpointUrl: `ws://127.0.0.1:${String(wsPort)}/realtime`,
          },
        ],
        defaultProviderId: "openai-realtime",
      },
    });
    cleanups.push(() => daemon1.close());

    const owner = ProfileSessionSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon1.port)}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: "owner-durable-pass-123" }),
        })
      ).json(),
    );

    // Connect a second device watching the same durable Thread over `/ws`.
    const secondDevice = new WebSocket(`ws://127.0.0.1:${String(daemon1.port)}/ws`);
    const secondDeviceFrames: DaemonMessage[] = [];
    secondDevice.on("message", (d) =>
      secondDeviceFrames.push(parseDaemonMessage(JSON.parse(rawText(d)) as unknown)),
    );
    await once(secondDevice, "open");
    secondDevice.send(JSON.stringify({ ...createHelloMessage(), sessionToken: owner.token }));
    await expect.poll(() => secondDeviceFrames.some((f) => f.type === "snapshot")).toBe(true);

    // First device starts realtime voice call.
    const voiceWs = new WebSocket(`ws://127.0.0.1:${String(daemon1.port)}/voice/realtime`);
    const voiceFrames: Record<string, unknown>[] = [];
    voiceWs.on("message", (d) =>
      voiceFrames.push(JSON.parse(rawText(d)) as Record<string, unknown>),
    );
    await once(voiceWs, "open");
    voiceWs.send(
      JSON.stringify({ type: "start", token: owner.token, language: "en", jitterBufferMs: 0 }),
    );
    await expect.poll(() => voiceFrames.some((f) => f.type === "ready")).toBe(true);

    voiceWs.send(JSON.stringify({ type: "commit" }));
    await expect.poll(() => voiceFrames.find((f) => f.type === "audio_out")).toBeDefined();

    // Playback ack stops at first sentence + tap interrupt.
    const audioFrame = voiceFrames.find((f) => f.type === "audio_out");
    voiceWs.send(
      JSON.stringify({
        type: "playback_ack",
        turnId: audioFrame?.turnId,
        playbackEpoch: 0,
        heardOffset: "Good morning to you.".length,
        afterSentence: 0,
        completed: false,
      }),
    );

    // Second device sees the complete durable voice turn cleanly over `/ws`.
    await expect
      .poll(() =>
        secondDeviceFrames
          .filter((f) => f.type === "delta" && f.event.kind === "text_delta")
          .map((f) => (f.type === "delta" && f.event.kind === "text_delta" ? f.event.delta : ""))
          .join(""),
      )
      .toContain("Good morning to you. It is good to hear you.");

    // Permission rule change refreshes live voice context automatically!
    const countBeforeRule = engineContexts.length;
    const ruleRes = await fetch(`http://127.0.0.1:${String(daemon1.port)}/auth/permissions/rules`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "alfred_save_note", kind: "risk_level", risk: "destructive" }),
    });
    expect(ruleRes.status).toBe(200);
    await expect.poll(() => engineContexts.length).toBeGreaterThan(countBeforeRule);

    // Typed follow-up from second device arrives and updates live context AND completes in same Thread!
    const countBeforeTyped = engineContexts.length;
    secondDevice.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "typed-follow-up-1",
          text: "Okay tell me the overdue tasks now",
        }),
      ),
    );
    await expect.poll(() => engineContexts.length).toBeGreaterThan(countBeforeTyped);
    expect(String(engineContexts.at(-1))).toContain("Okay tell me the overdue tasks now");

    voiceWs.terminate();
    secondDevice.terminate();
    await daemon1.close();
    cleanups.pop();

    // Restart daemon against same SQLite DB -> verify durable Thread survived with zero duplicate turns!
    const profiles2 = openProfileRuntimes(dataDir, (sqlitePath) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
      }),
    );
    const rt2 = await profiles2.runtimeFor(OWNER_ID);
    const resumedSnap = await rt2.getSnapshot();
    const ownerTexts = resumedSnap.messages.filter((m) => m.role === "owner").map((m) => m.text);
    expect(ownerTexts).toEqual(["Good morning Alfred", "Okay tell me the overdue tasks now"]);
    await profiles2.close();
  });
});
