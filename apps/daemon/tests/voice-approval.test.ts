import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  VoiceApprovalDecisionResponseSchema,
  VoiceApprovalPromptResponseSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
  type ProfileStore,
} from "../index.ts";

const OWNER_PASSWORD = "example-voice-approval-owner-password";
const MEMBER_PASSWORD = "example-voice-approval-member-password";

interface WsClient {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connectWs(port: number, token: string): Promise<WsClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: {
    match: (message: DaemonMessage) => boolean;
    resolve: (message: DaemonMessage) => void;
  }[] = [];
  ws.on("message", (data: Buffer) => {
    const message = parseDaemonMessage(JSON.parse(data.toString("utf8")));
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter?.resolve(message);
    } else {
      inbox.push(message);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
  return {
    next(match) {
      const index = inbox.findIndex(match);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0] as DaemonMessage);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
    send(payload) {
      ws.send(JSON.stringify(payload));
    },
    close() {
      ws.close();
    },
  };
}

function wireJson(data: RawData): unknown {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

function silentWav(milliseconds = 500): Buffer {
  const data = (16_000 * 2 * milliseconds) / 1000;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data, 40);
  return Buffer.concat([header, Buffer.alloc(data)]);
}

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";
const isPendingApproval = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending";
const approvalWithStatus =
  (status: Approval["status"]) =>
  (m: DaemonMessage): boolean =>
    m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === status;
const agentFinished = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId !== "";

function approvalOf(message: DaemonMessage): Approval {
  if (message.type !== "delta" || message.event.kind !== "approval") {
    throw new Error(`expected an approval delta, got ${message.type}`);
  }
  return message.event.approval;
}

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

describe("Spoken Approval in Voice mode", () => {
  const dirs: string[] = [];
  const sockets: WebSocket[] = [];
  const clients: WsClient[] = [];
  const servers: DaemonServer[] = [];
  const recognizers: WebSocketServer[] = [];
  const synthesizers: ReturnType<typeof createServer>[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const client of clients.splice(0)) client.close();
    for (const srv of servers.splice(0)) await srv.close();
    for (const rec of recognizers.splice(0)) {
      for (const client of rec.clients) client.terminate();
      rec.close();
    }
    for (const synth of synthesizers.splice(0)) {
      await new Promise<void>((resolve) =>
        synth.close(() => {
          resolve();
        }),
      );
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function setup(
    options: {
      calls?: { id: string; name: string; arguments: Record<string, unknown> }[];
      decisionWindowMs?: number;
      voiceAllowed?: (tool: string, profileId: string) => boolean;
      clock?: { now: number };
      transcripts?: { partial?: string; final: string; language?: "en" | "it" };
      createMember?: boolean;
      setupStore?: (store: ProfileStore, ownerToken: string) => Promise<void> | void;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-voice-approval-"));
    dirs.push(dir);

    const calls = options.calls ?? [
      { id: "call-1", name: "alfred_save_note", arguments: { text: "Buy milk" } },
    ];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const turnPair = () => [
      fauxAssistantMessage(
        calls.map((call) => fauxToolCall(call.name, call.arguments as never, { id: call.id })),
        { stopReason: "toolUse" },
      ),
      (context: AiContext) => {
        const results = calls.map((call) => toolResultText(context, call.id)).join(" | ");
        return fauxAssistantMessage(`Done: ${results}`);
      },
    ];
    faux.setResponses([...turnPair(), ...turnPair()]);
    const models = createModels();
    models.setProvider(faux.provider);

    const clock = options.clock ?? { now: Date.UTC(2026, 11, 17, 15, 0, 0) };
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      { now: () => clock.now },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);

    const spokenPrompts: { input: string; language: string }[] = [];
    const synthesizer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.once("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string;
          language: string;
        };
        spokenPrompts.push({ input: body.input, language: body.language });
        res.writeHead(200, { "content-type": "audio/wav" });
        res.end(silentWav(400));
      });
    });
    synthesizers.push(synthesizer);
    synthesizer.listen(0, "127.0.0.1");
    await once(synthesizer, "listening");
    const synthAddress = synthesizer.address();
    if (synthAddress === null || typeof synthAddress === "string") {
      throw new Error("Missing synthesizer port");
    }

    const recognizer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    recognizers.push(recognizer);
    await once(recognizer, "listening");
    const recAddress = recognizer.address();
    if (recAddress === null || typeof recAddress === "string") {
      throw new Error("Missing recognizer port");
    }
    recognizer.on("connection", (socket) => {
      socket.send(JSON.stringify({ type: "session.created" }));
      socket.on("message", (data, binary) => {
        if (binary) {
          if (options.transcripts?.partial !== undefined) {
            socket.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.delta",
                transcript: options.transcripts.partial,
              }),
            );
          }
          if (options.transcripts !== undefined) {
            socket.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                transcript: options.transcripts.final,
                ...(options.transcripts.language === undefined
                  ? {}
                  : { language: options.transcripts.language }),
              }),
            );
          }
          return;
        }
        const msg = wireJson(data) as { type: string };
        if (msg.type === "session.update") {
          socket.send(JSON.stringify({ type: "session.updated" }));
        }
      });
    });

    const server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      voice: {
        recognitionUrl: `ws://127.0.0.1:${String(recAddress.port)}/v1/audio/transcriptions/realtime`,
        synthesisUrl: `http://127.0.0.1:${String(synthAddress.port)}/v1/audio/speech`,
      },
      voiceApproval: {
        ...(options.decisionWindowMs === undefined
          ? {}
          : { decisionWindowMs: options.decisionWindowMs }),
        ...(options.voiceAllowed === undefined ? {} : { voiceAllowed: options.voiceAllowed }),
        now: () => clock.now,
      },
    });
    servers.push(server);

    const origin = `http://127.0.0.1:${String(server.port)}`;
    const signIn = async (username: string, password: string) => {
      const res = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      return ProfileSessionSchema.parse(await res.json());
    };
    const ownerSession = await signIn("owner", OWNER_PASSWORD);
    let memberToken: string | undefined;
    if (options.createMember) {
      await fetch(`${origin}/auth/profiles`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerSession.token}`,
        },
        body: JSON.stringify({ username: "member", password: MEMBER_PASSWORD }),
      });
      const temporaryMember = await signIn("member", MEMBER_PASSWORD);
      const changed = await fetch(`${origin}/auth/password`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${temporaryMember.token}`,
        },
        body: JSON.stringify({ password: `${MEMBER_PASSWORD}-final` }),
      });
      memberToken = ProfileSessionSchema.parse(await changed.json()).token;
    }
    await options.setupStore?.(profiles.store, ownerSession.token);

    const post = (path: string, body: unknown, token = ownerSession.token) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });

    const openWs = async (token = ownerSession.token) => {
      const client = await connectWs(server.port, token);
      clients.push(client);
      await client.next(isSnapshot);
      return client;
    };

    const openVoice = async (startPayload: Record<string, unknown>, token = ownerSession.token) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/voice`);
      sockets.push(ws);
      const events: Record<string, unknown>[] = [];
      ws.on("message", (data) => {
        events.push(wireJson(data) as Record<string, unknown>);
      });
      await once(ws, "open");
      ws.send(JSON.stringify({ type: "start", token, ...startPayload }));
      return { ws, events };
    };

    return {
      origin,
      clock,
      store: profiles.store,
      ownerToken: ownerSession.token,
      memberToken,
      spokenPrompts,
      post,
      openWs,
      openVoice,
    };
  }

  it("reads back pending action & parameters and approves in English via ASR without a second tap", async () => {
    const env = await setup({
      transcripts: { partial: "yes app", final: "yes approve it", language: "en" },
    });
    const ws = await env.openWs();
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-en-approve",
        text: "Save a note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));

    const promptRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-en-1",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      language: "en",
    });
    expect(promptRes.status).toBe(200);
    const prompt = VoiceApprovalPromptResponseSchema.parse(await promptRes.json());
    expect(prompt.eligible).toBe(true);
    expect(prompt.status).toBe("eligible");
    expect(prompt.captureAllowed).toBe(true);
    expect(prompt.promptText).toContain("Alfred wants to Save a note");
    expect(prompt.promptText).toContain("text Buy milk");
    expect(prompt.promptText).toContain("Say approve or reject");
    expect(prompt.sentences?.length).toBeGreaterThanOrEqual(2);
    expect(env.spokenPrompts.map((p) => p.language)).toContain("en");

    // Capture over /voice during the decision window: partial must NOT resolve it.
    const mic = await env.openVoice({
      language: "en",
      mode: "voice",
      voiceSessionId: "vs-en-1",
      approvalWindowId: prompt.windowId,
    });
    await expect.poll(() => mic.events).toContainEqual({ type: "ready" });
    mic.ws.send(Buffer.from([0, 0, 0, 0]));
    await expect.poll(() => mic.events).toContainEqual({ type: "partial", text: "yes app" });
    expect(env.store.approvals.pendingFor("owner", pending.id)).toBeDefined();

    await expect
      .poll(() => mic.events)
      .toContainEqual({
        type: "final",
        text: "yes approve it",
        language: "en",
        approvalWindowId: prompt.windowId,
      });

    const decideRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-en-1",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "yes approve it",
      isFinal: true,
      source: "asr_final",
      language: "en",
    });
    expect(decideRes.status).toBe(200);
    const decided = VoiceApprovalDecisionResponseSchema.parse(await decideRes.json());
    expect(decided).toMatchObject({
      accepted: true,
      decision: "approve",
      approvalId: pending.id,
      status: "approved",
    });

    await ws.next(approvalWithStatus("approved"));
    await ws.next(agentFinished);
    expect(env.store.demoNotes.list("owner")).toEqual(["Buy milk"]);
  });

  it("reads back and supports Italian approve and reject decisions", async () => {
    const approveEnv = await setup();
    const ws1 = await approveEnv.openWs();
    ws1.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-it-approve",
        text: "Salva nota",
      }),
    );
    const pending1 = approvalOf(await ws1.next(isPendingApproval));

    const prompt1 = VoiceApprovalPromptResponseSchema.parse(
      await (
        await approveEnv.post("/voice/approval/prompt", {
          voiceSessionId: "vs-it-1",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending1.id,
          digest: pending1.digest,
          language: "it",
        })
      ).json(),
    );
    expect(prompt1.promptText).toContain("Di' approva o rifiuta.");

    const decide1 = VoiceApprovalDecisionResponseSchema.parse(
      await (
        await approveEnv.post("/voice/approval/decide", {
          voiceSessionId: "vs-it-1",
          windowId: prompt1.windowId,
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending1.id,
          digest: pending1.digest,
          transcript: "sì approva",
          isFinal: true,
          source: "asr_final",
        })
      ).json(),
    );
    expect(decide1).toMatchObject({ accepted: true, decision: "approve", status: "approved" });
    await ws1.next(agentFinished);
    expect(approveEnv.store.demoNotes.list("owner")).toEqual(["Buy milk"]);

    // Italian reject ("rifiuta" / "nega")
    const rejectEnv = await setup();
    const ws2 = await rejectEnv.openWs();
    ws2.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-it-reject",
        text: "Salva nota",
      }),
    );
    const pending2 = approvalOf(await ws2.next(isPendingApproval));
    const prompt2 = VoiceApprovalPromptResponseSchema.parse(
      await (
        await rejectEnv.post("/voice/approval/prompt", {
          voiceSessionId: "vs-it-2",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending2.id,
          digest: pending2.digest,
          language: "it",
        })
      ).json(),
    );
    const decide2 = VoiceApprovalDecisionResponseSchema.parse(
      await (
        await rejectEnv.post("/voice/approval/decide", {
          voiceSessionId: "vs-it-2",
          windowId: prompt2.windowId,
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending2.id,
          digest: pending2.digest,
          transcript: "nega",
          isFinal: true,
          source: "asr_final",
        })
      ).json(),
    );
    expect(decide2).toMatchObject({ accepted: true, decision: "reject", status: "rejected" });
    await ws2.next(approvalWithStatus("rejected"));
    await ws2.next(agentFinished);
    expect(rejectEnv.store.demoNotes.list("owner")).toEqual([]);
  });

  it("blocks replay of a consumed spoken decision and executes at most once", async () => {
    const env = await setup();
    const ws = await env.openWs();
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-replay",
        text: "Save a note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));
    const prompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-replay",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending.id,
          digest: pending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );

    const payload = {
      voiceSessionId: "vs-replay",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "approve",
      isFinal: true,
      source: "asr_final",
    };

    const [first, second] = await Promise.all([
      env.post("/voice/approval/decide", payload),
      env.post("/voice/approval/decide", payload),
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const third = await env.post("/voice/approval/decide", payload);
    expect(third.status).toBe(409);
    const thirdBody = VoiceApprovalDecisionResponseSchema.parse(await third.json());
    expect(thirdBody.accepted).toBe(false);
    expect(thirdBody.reason).toBe("window_consumed");

    await ws.next(agentFinished);
    expect(env.store.demoNotes.list("owner")).toEqual(["Buy milk"]);
  });

  it("handles simultaneous tap and voice decision race with at most one atomic commit", async () => {
    const env = await setup();
    const ws = await env.openWs();
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-race",
        text: "Save a note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));
    const prompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-race",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending.id,
          digest: pending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );

    // Fire WS tap decision and HTTP voice decision concurrently.
    ws.send({
      type: "approval_decision",
      requestId: "tap-race-1",
      approvalId: pending.id,
      decision: "approve",
      digest: pending.digest,
    });
    const voiceRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-race",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "reject",
      isFinal: true,
      source: "asr_final",
    });

    await ws.next(agentFinished);
    // Exactly one note saved or zero (never two outcomes); if tap won, note saved once and voice refused.
    const notes = env.store.demoNotes.list("owner");
    if (voiceRes.status === 200) {
      expect(notes).toEqual([]);
    } else {
      expect(voiceRes.status).toBe(409);
      expect(notes).toEqual(["Buy milk"]);
    }
  });

  it("refuses partials, ambient playback, echo, model replies, unrelated yes, ambiguity, remember phrases, changed digest, wrong binding, and expired windows", async () => {
    const clock = { now: Date.UTC(2026, 11, 17, 15, 0, 0) };
    const env = await setup({ clock, decisionWindowMs: 10_000 });
    const ws = await env.openWs();
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-guards",
        text: "Save a note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));
    const prompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-guards",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending.id,
          digest: pending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );

    const attempt = async (overrides: Record<string, unknown>, expectedReason: string) => {
      const res = await env.post("/voice/approval/decide", {
        voiceSessionId: "vs-guards",
        windowId: prompt.windowId,
        threadId: DEFAULT_MAIN_THREAD_ID,
        approvalId: pending.id,
        digest: pending.digest,
        transcript: "approve",
        isFinal: true,
        source: "asr_final",
        ...overrides,
      });
      expect(res.status).toBe(409);
      const body = VoiceApprovalDecisionResponseSchema.parse(await res.json());
      expect(body.accepted).toBe(false);
      expect(body.reason).toBe(expectedReason);
      expect(env.store.approvals.pendingFor("owner", pending.id)).toBeDefined();
    };

    // Partial transcript
    await attempt({ isFinal: false }, "partial_transcript");
    // Ambient playback & Agent model reply sources
    await attempt({ source: "ambient_playback" }, "untrusted_source");
    await attempt({ source: "agent_reply" }, "untrusted_source");
    // Prompt echo text
    await attempt({ transcript: prompt.promptText }, "ambiguous_utterance");
    // Most of the prompt heard back is echo too; the choice it offers is not.
    await attempt(
      { transcript: prompt.promptText.split(". ").slice(0, 3).join(". ") },
      "ambiguous_utterance",
    );
    // Unrelated "yes"
    await attempt({ transcript: "yes" }, "unrelated_affirmation");
    await attempt({ transcript: "sì grazie" }, "unrelated_affirmation");
    // Ambiguous / negated / contradictory
    await attempt({ transcript: "don't approve" }, "ambiguous_utterance");
    await attempt({ transcript: "maybe approve" }, "ambiguous_utterance");
    await attempt({ transcript: "approve?" }, "ambiguous_utterance");
    // Combined remember phrase when Standing Approval is not allowed must not half-execute
    await attempt({ transcript: "approve and don't ask again" }, "remember_forbidden");
    await attempt({ transcript: "approve and remember for all tools" }, "remember_scope_unclear");
    // Changed digest
    await attempt({ digest: "b".repeat(64) }, "approval_mismatch");
    // Wrong voice session or thread binding
    await attempt({ voiceSessionId: "vs-other" }, "window_unavailable");
    await attempt({ threadId: "direct:other" }, "window_unavailable");

    // Active playback state blocks both /voice capture and /voice/approval/decide
    await env.post("/voice/approval/state", {
      voiceSessionId: "vs-guards",
      windowId: prompt.windowId,
      playbackActive: true,
    });
    await attempt({ transcript: "approve" }, "playback_active");
    const blockedMic = await env.openVoice({
      language: "en",
      mode: "voice",
      voiceSessionId: "vs-guards",
      approvalWindowId: prompt.windowId,
    });
    await expect
      .poll(() => blockedMic.events)
      .toContainEqual({ type: "error", message: "Audio playback is still active." });

    await env.post("/voice/approval/state", {
      voiceSessionId: "vs-guards",
      windowId: prompt.windowId,
      playbackActive: false,
    });

    // Expiry enforcement
    clock.now += 10_001;
    await attempt({ transcript: "approve" }, "window_expired");
    expect(env.store.demoNotes.list("owner")).toEqual([]);
  });

  it("refuses spoken decision when multiple Approvals are pending in the Thread until disambiguated", async () => {
    const env = await setup({
      calls: [
        { id: "call-a", name: "alfred_save_note", arguments: { text: "First note" } },
        { id: "call-b", name: "alfred_save_note", arguments: { text: "Second note" } },
      ],
    });
    const ws = await env.openWs();
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-multi",
        text: "Save two notes",
      }),
    );
    const first = approvalOf(await ws.next(isPendingApproval));
    const second = approvalOf(await ws.next(isPendingApproval));

    const promptRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-multi",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: first.id,
      digest: first.digest,
      language: "en",
      speak: false,
    });
    expect(promptRes.status).toBe(200);
    const prompt = VoiceApprovalPromptResponseSchema.parse(await promptRes.json());
    expect(prompt.eligible).toBe(false);
    expect(prompt.status).toBe("multiple_pending");
    expect(prompt.captureAllowed).toBe(false);

    // Disambiguate one by touch tap -> now only 1 remains and voice works for the remaining one!
    ws.send({
      type: "approval_decision",
      requestId: "tap-first",
      approvalId: first.id,
      decision: "reject",
      digest: first.digest,
    });
    await ws.next(approvalWithStatus("rejected"));

    const secondPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-multi",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: second.id,
          digest: second.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );
    expect(secondPrompt.eligible).toBe(true);
    const decideSecond = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-multi",
      windowId: secondPrompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: second.id,
      digest: second.digest,
      transcript: "approve",
      isFinal: true,
      source: "asr_final",
    });
    expect(decideSecond.status).toBe(200);
    await ws.next(agentFinished);
    expect(env.store.demoNotes.list("owner")).toEqual(["Second note"]);
  });

  it("enforces destructive password requirement and stops capture immediately", async () => {
    const env = await setup({
      calls: [{ id: "call-del", name: "alfred_delete_note", arguments: { text: "Secret note" } }],
    });
    const ws = await env.openWs();

    // Start an ordinary voice recording BEFORE the destructive approval arrives.
    const activeMic = await env.openVoice({
      language: "en",
      mode: "voice",
      voiceSessionId: "vs-destructive",
    });
    await expect.poll(() => activeMic.events).toContainEqual({ type: "ready" });

    // Trigger prompt registration for session state + submit turn causing destructive approval.
    await env.post("/voice/approval/state", { voiceSessionId: "vs-destructive", muted: false });
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-destructive",
        text: "Delete note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));
    expect(pending.risk).toBe("destructive");

    // Existing open /voice capture stops immediately!
    await expect
      .poll(() => activeMic.events)
      .toContainEqual({
        type: "error",
        message: "Voice capture stopped for an approval check.",
      });

    const prompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-destructive",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: pending.id,
          digest: pending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );
    expect(prompt.eligible).toBe(false);
    expect(prompt.status).toBe("password_required");
    expect(prompt.captureAllowed).toBe(false);

    // Attempting to open /voice capture while destructive approval awaits is refused.
    const rejectedMic = await env.openVoice({
      language: "en",
      mode: "voice",
      voiceSessionId: "vs-destructive",
    });
    await expect
      .poll(() => rejectedMic.events)
      .toContainEqual({
        type: "error",
        message: "Password required for a pending approval. Voice capture is stopped.",
      });

    // Spoken credentials are never accepted by the schema or endpoint.
    const badRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-destructive",
      windowId: "vaw-fake",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "approve",
      isFinal: true,
      password: OWNER_PASSWORD,
    });
    expect(badRes.status).toBe(400);
  });

  it("enforces Owner-only restrictions before and after parking", async () => {
    const env = await setup({ createMember: true });
    const memberWs = await env.openWs(env.memberToken);

    // Non-Owner cannot modify voice consent policy.
    const forbiddenPolicy = await env.post(
      "/voice/approval/policy",
      { tool: "alfred_save_note", voiceAllowed: false },
      env.memberToken,
    );
    expect(forbiddenPolicy.status).toBe(403);

    // Member submits a call; Owner tightens rule to owner_explicit before spoken decision.
    memberWs.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-member-note",
        text: "Save a note",
      }),
    );
    const memberPending = approvalOf(await memberWs.next(isPendingApproval));

    const memberPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post(
          "/voice/approval/prompt",
          {
            voiceSessionId: "vs-member",
            threadId: DEFAULT_MAIN_THREAD_ID,
            approvalId: memberPending.id,
            digest: memberPending.digest,
            language: "en",
            speak: false,
          },
          env.memberToken,
        )
      ).json(),
    );
    expect(memberPrompt.eligible).toBe(true);

    const ruleRes = await env.post(
      "/auth/permissions/rules",
      { kind: "owner_explicit", tool: "alfred_save_note", required: true },
      env.ownerToken,
    );
    expect(ruleRes.status).toBe(200);

    const blockedByOwner = await env.post(
      "/voice/approval/decide",
      {
        voiceSessionId: "vs-member",
        windowId: memberPrompt.windowId,
        threadId: DEFAULT_MAIN_THREAD_ID,
        approvalId: memberPending.id,
        digest: memberPending.digest,
        transcript: "approve",
        isFinal: true,
        source: "asr_final",
      },
      env.memberToken,
    );
    expect(blockedByOwner.status).toBe(403);
    expect(VoiceApprovalDecisionResponseSchema.parse(await blockedByOwner.json()).reason).toBe(
      "owner_only",
    );

    // When owner_explicit is already active before submission, the Approval routes to Owner's inbox
    // (requestedBy = "member"): Member gets owner_only and Owner cannot voice-approve an inbox-only
    // Approval from Member's Thread inside Owner's Main Thread.
    const env2 = await setup({ createMember: true });
    await env2.post(
      "/auth/permissions/rules",
      { kind: "owner_explicit", tool: "alfred_save_note", required: true },
      env2.ownerToken,
    );
    const ownerWs2 = await env2.openWs(env2.ownerToken);
    const memberWs2 = await env2.openWs(env2.memberToken);
    memberWs2.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-member-routed",
        text: "Save a note",
      }),
    );
    const routedToOwner = approvalOf(await ownerWs2.next(isPendingApproval));
    expect(routedToOwner.requestedBy).toBe("member");

    const memberPrompt2 = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env2.post(
          "/voice/approval/prompt",
          {
            voiceSessionId: "vs-member-2",
            threadId: DEFAULT_MAIN_THREAD_ID,
            approvalId: routedToOwner.id,
            digest: routedToOwner.digest,
            language: "en",
            speak: false,
          },
          env2.memberToken,
        )
      ).json(),
    );
    expect(memberPrompt2.eligible).toBe(false);
    expect(memberPrompt2.status).toBe("owner_only");

    const ownerForegroundPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env2.post(
          "/voice/approval/prompt",
          {
            voiceSessionId: "vs-owner-2",
            threadId: DEFAULT_MAIN_THREAD_ID,
            approvalId: routedToOwner.id,
            digest: routedToOwner.digest,
            language: "en",
            speak: false,
          },
          env2.ownerToken,
        )
      ).json(),
    );
    expect(ownerForegroundPrompt.eligible).toBe(false);
    expect(ownerForegroundPrompt.status).toBe("unavailable");
  });

  it("enforces per-action voiceAllowed policy and mute state", async () => {
    const env = await setup();
    const ownerWs = await env.openWs(env.ownerToken);
    ownerWs.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-owner-policy",
        text: "Save a note",
      }),
    );
    const ownerPending = approvalOf(await ownerWs.next(isPendingApproval));
    const policyRes = await env.post("/voice/approval/policy", {
      tool: "alfred_save_note",
      voiceAllowed: false,
    });
    expect(policyRes.status).toBe(200);

    const disabledPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-owner-policy",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: ownerPending.id,
          digest: ownerPending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );
    expect(disabledPrompt.eligible).toBe(false);
    expect(disabledPrompt.status).toBe("voice_disabled");
    expect(disabledPrompt.captureAllowed).toBe(false);

    // Re-enable voiceAllowed, then verify mute enforcement
    await env.post("/voice/approval/policy", {
      tool: "alfred_save_note",
      voiceAllowed: true,
    });
    const mutedPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-owner-muted",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: ownerPending.id,
          digest: ownerPending.digest,
          language: "en",
          muted: true,
          speak: false,
        })
      ).json(),
    );
    expect(mutedPrompt.eligible).toBe(false);
    expect(mutedPrompt.status).toBe("muted");
    expect(mutedPrompt.captureAllowed).toBe(false);

    // Also if muted after opening an eligible window, decide refuses with muted.
    const openPrompt = VoiceApprovalPromptResponseSchema.parse(
      await (
        await env.post("/voice/approval/prompt", {
          voiceSessionId: "vs-owner-mute-after",
          threadId: DEFAULT_MAIN_THREAD_ID,
          approvalId: ownerPending.id,
          digest: ownerPending.digest,
          language: "en",
          speak: false,
        })
      ).json(),
    );
    expect(openPrompt.eligible).toBe(true);
    await env.post("/voice/approval/state", {
      voiceSessionId: "vs-owner-mute-after",
      windowId: openPrompt.windowId,
      muted: true,
    });
    const mutedDecide = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-owner-mute-after",
      windowId: openPrompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: ownerPending.id,
      digest: ownerPending.digest,
      transcript: "approve",
      isFinal: true,
      source: "asr_final",
    });
    expect(mutedDecide.status).toBe(409);
    expect(VoiceApprovalDecisionResponseSchema.parse(await mutedDecide.json()).reason).toBe(
      "muted",
    );
  });
});
