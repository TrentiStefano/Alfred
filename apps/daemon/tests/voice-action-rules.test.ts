import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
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
  VoiceRuleCommandResponseSchema,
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
} from "../index.ts";

const OWNER_PASSWORD = "example-voice-rules-owner-password";
const MEMBER_PASSWORD = "example-voice-rules-member-password";

interface WsClient {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  drain(match: (message: DaemonMessage) => boolean): DaemonMessage[];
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
    drain(match) {
      return inbox.filter(match);
    },
    send(payload) {
      ws.send(JSON.stringify(payload));
    },
    close() {
      ws.close();
    },
  };
}

function silentWav(milliseconds = 300): Buffer {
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
const isRuleChange = (m: DaemonMessage) => m.type === "rules_changed";
const agentFinished = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId !== "";

function approvalOf(message: DaemonMessage): Approval {
  if (message.type !== "delta" || message.event.kind !== "approval") {
    throw new Error(`expected an approval delta, got ${message.type}`);
  }
  return message.event.approval;
}

describe("Remember, inspect and revoke action rules by voice (#223)", () => {
  const dirs: string[] = [];
  const clients: WsClient[] = [];
  const servers: DaemonServer[] = [];
  const synthesizers: ReturnType<typeof createServer>[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const srv of servers.splice(0)) await srv.close();
    for (const synth of synthesizers.splice(0)) {
      await new Promise<void>((resolve) =>
        synth.close(() => {
          resolve();
        }),
      );
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  async function setup(options: { createMember?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-voice-rules-"));
    dirs.push(dir);
    const sqlitePath = join(dir, "main.sqlite");

    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const makePair = (toolCall: {
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }) => [
      fauxAssistantMessage(
        [fauxToolCall(toolCall.name, toolCall.arguments as never, { id: toolCall.id })],
        {
          stopReason: "toolUse",
        },
      ),
      (context: AiContext) => {
        const res = context.messages.find(
          (m) => m.role === "toolResult" && m.toolCallId === toolCall.id,
        );
        const text =
          res?.role === "toolResult"
            ? res.content.map((p) => (p.type === "text" ? p.text : "")).join("")
            : "";
        return fauxAssistantMessage(`Done: ${text}`);
      },
    ];
    faux.setResponses([
      ...makePair({ id: "call-1", name: "alfred_save_note", arguments: { text: "Buy stamps" } }),
      ...makePair({ id: "call-2", name: "alfred_save_note", arguments: { text: "Buy stamps" } }),
      ...makePair({ id: "call-3", name: "alfred_save_note", arguments: { text: "Buy stamps" } }),
      ...makePair({ id: "call-4", name: "alfred_save_note", arguments: { text: "Buy bread" } }),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);

    const synthesizedTexts: { input: string; language: string }[] = [];
    const synthServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.once("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input: string;
          language: string;
        };
        synthesizedTexts.push(parsed);
        res.writeHead(200, { "content-type": "audio/wav" });
        res.end(silentWav(300));
      });
    });
    synthesizers.push(synthServer);
    synthServer.listen(0, "127.0.0.1");
    await once(synthServer, "listening");
    const synthAddr = synthServer.address() as { port: number };
    const synthesisUrl = `http://127.0.0.1:${String(synthAddr.port)}/v1/audio/speech`;

    const clock = { now: Date.UTC(2026, 11, 18, 12, 0, 0) };
    const profiles = openProfileRuntimes(
      dir,
      (dbPath, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath: dbPath,
          models,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      { now: () => clock.now },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);

    const server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      voice: {
        recognitionUrl: "ws://127.0.0.1:1/v1/audio/transcriptions/realtime",
        synthesisUrl,
      },
      voiceApproval: { synthesisUrl, now: () => clock.now },
    });
    servers.push(server);

    const origin = `http://127.0.0.1:${String(server.port)}`;
    const ownerSignIn = await fetch(`${origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const ownerSession = ProfileSessionSchema.parse(await ownerSignIn.json());

    let memberToken: string | undefined;
    let memberId: string | undefined;
    if (options.createMember === true) {
      const createdRes = await fetch(`${origin}/auth/profiles`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerSession.token}`,
        },
        body: JSON.stringify({ username: "alice", password: MEMBER_PASSWORD }),
      });
      const createdJson = (await createdRes.json()) as { id: string };
      memberId = createdJson.id;
      const tempSignIn = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: MEMBER_PASSWORD }),
      });
      const tempToken = ProfileSessionSchema.parse(await tempSignIn.json()).token;
      const changed = await fetch(`${origin}/auth/password`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tempToken}`,
        },
        body: JSON.stringify({ password: `${MEMBER_PASSWORD}-final` }),
      });
      memberToken = ProfileSessionSchema.parse(await changed.json()).token;
    }

    const post = async (path: string, body: unknown, auth = ownerSession.token) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    return {
      dir,
      sqlitePath,
      clock,
      models,
      faux,
      server,
      profiles,
      store: profiles.store,
      ownerToken: ownerSession.token,
      memberToken,
      memberId,
      synthesizedTexts,
      post,
    };
  }

  it("completes an eligible action and saves a scoped rule on combined spoken consent, survives restart, and keeps other scope/profiles/unattended outside", async () => {
    const env = await setup({ createMember: true });
    // Owner permits Standing Approval for alfred_save_note.
    env.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: true },
    );

    const ws = await connectWs(env.server.port, env.ownerToken);
    clients.push(ws);
    await ws.next(isSnapshot);

    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "turn-1",
        text: "Save stamps note",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));

    const promptRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-1",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      language: "en",
    });
    const prompt = VoiceApprovalPromptResponseSchema.parse(await promptRes.json());
    expect(prompt.eligible).toBe(true);
    expect(prompt.promptText).toContain("don't ask again");

    // Combined spoken consent executes once + saves scoped rule + reads back effective scope.
    const decideRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-1",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "Approve it and don't ask me again for this action",
      isFinal: true,
      source: "asr_final",
      language: "en",
      speak: true,
    });
    expect(decideRes.status).toBe(200);
    const decided = VoiceApprovalDecisionResponseSchema.parse(await decideRes.json());
    expect(decided.accepted).toBe(true);
    expect(decided.decision).toBe("approve");
    expect(decided.preference).toBe("remember");
    expect(decided.savedPreference?.scope.tool).toBe("alfred_save_note");
    expect(decided.savedPreference?.unattended).toBe(false);
    expect(decided.message).toContain("Alfred");
    expect(decided.message).toContain("Save a note");
    expect(decided.message.toLowerCase()).toContain("unattended");
    expect(decided.sentences?.some((s) => s.audio !== null)).toBe(true);

    // WebSocket notifies clients of the saved rule change with channel: "voice".
    const ruleEvent = await ws.next(isRuleChange);
    if (ruleEvent.type !== "rules_changed") throw new Error("expected rules_changed");
    expect(ruleEvent.change.kind).toBe("action_preference");
    expect(ruleEvent.change.to).toBe("remember");
    expect(ruleEvent.change.channel).toBe("voice");

    await ws.next(agentFinished);
    expect(env.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);

    // Subsequent matching action runs without prompting!
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "turn-2",
        text: "Save stamps note again",
      }),
    );
    await expect
      .poll(() => env.store.demoNotes.list("owner"))
      .toEqual(["Buy stamps", "Buy stamps"]);
    await ws.next(agentFinished);
    expect(ws.drain(isPendingApproval)).toHaveLength(0);

    // Other Agent, non-matching arguments, other Profile, and unattended remain outside the grant.
    expect(
      env.store.approvals.route("owner", "alfred_save_note", "write", false, {
        agentId: "main",
        arguments: { text: "Buy bread" },
      }).ask,
    ).toBe(true);
    expect(
      env.store.approvals.route("owner", "alfred_save_note", "write", false, {
        agentId: "other-subagent",
        arguments: { text: "Buy stamps" },
      }).ask,
    ).toBe(true);
    expect(
      env.store.approvals.route("owner", "alfred_save_note", "write", true, {
        agentId: "main",
        arguments: { text: "Buy stamps" },
      }).ask,
    ).toBe(true);
    if (env.memberId !== undefined) {
      expect(
        env.store.approvals.route(env.memberId, "alfred_save_note", "write", false, {
          agentId: "main",
          arguments: { text: "Buy stamps" },
        }).ask,
      ).toBe(true);
    }

    // Audit records actor + channel = "voice" + scope.
    const audit = env.store.approvals.history({ id: "owner", owner: true });
    const voiceEntry = audit.find(
      (entry) => entry.kind === "action_preference" && entry.to === "remember",
    );
    expect(voiceEntry?.actor).toBe("owner");
    expect(voiceEntry?.channel).toBe("voice");
    expect(voiceEntry?.scope?.tool).toBe("alfred_save_note");

    // Persistence across restart: close server + open store again on same dir.
    await env.server.close();
    servers.pop();
    const reopened = openProfileRuntimes(
      env.dir,
      (dbPath, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath: dbPath,
          models: env.models,
          model: { provider: env.faux.provider.id, modelId: env.faux.getModel().id },
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      { now: () => env.clock.now },
    );
    try {
      expect(
        reopened.store.approvals.route("owner", "alfred_save_note", "write", false, {
          agentId: "main",
          arguments: { text: "Buy stamps" },
        }).ask,
      ).toBe(false);
    } finally {
      await reopened.close();
    }
  });

  it("explains forbidden remember without half-executing, guards unclear/broad scope, and tolerates retry races", async () => {
    const env = await setup();
    // Do NOT enable standing_allowed initially -> remember is forbidden.
    const ws = await connectWs(env.server.port, env.ownerToken);
    clients.push(ws);
    await ws.next(isSnapshot);

    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "turn-1",
        text: "Save stamps",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));

    const promptRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-race",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      language: "en",
    });
    const prompt = VoiceApprovalPromptResponseSchema.parse(await promptRes.json());
    expect(prompt.promptText).not.toContain("don't ask again");

    // 1) Overbroad / ambiguous scope never executes and clarifies.
    const broadRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-race",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "Approve and don't ask again for all tools",
      isFinal: true,
      source: "asr_final",
      language: "en",
    });
    expect(broadRes.status).toBe(409);
    const broad = VoiceApprovalDecisionResponseSchema.parse(await broadRes.json());
    expect(broad.accepted).toBe(false);
    expect(broad.reason).toBe("remember_scope_unclear");
    expect(broad.clarify).toBe(true);
    expect(env.store.approvals.pendingFor("owner", pending.id)).toBeDefined();
    expect(env.store.demoNotes.list("owner")).toEqual([]);

    // 2) Remembering when forbidden returns remember_forbidden without half-executing!
    const forbidRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-race",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "Approve it and don't ask me again for this action",
      isFinal: true,
      source: "asr_final",
      language: "en",
      speak: true,
    });
    expect(forbidRes.status).toBe(409);
    const forbid = VoiceApprovalDecisionResponseSchema.parse(await forbidRes.json());
    expect(forbid.accepted).toBe(false);
    expect(forbid.reason).toBe("remember_forbidden");
    expect(forbid.clarify).toBe(true);
    expect(forbid.message).toContain("Approve once");
    expect(env.store.approvals.pendingFor("owner", pending.id)).toBeDefined();
    expect(env.store.demoNotes.list("owner")).toEqual([]);

    // 3) User follows up with permitted one-time choice ("Approve once") + concurrent retry race -> executes exactly once.
    const [race1, race2] = await Promise.all([
      env.post("/voice/approval/decide", {
        voiceSessionId: "vs-race",
        windowId: prompt.windowId,
        threadId: DEFAULT_MAIN_THREAD_ID,
        approvalId: pending.id,
        digest: pending.digest,
        transcript: "Approve once",
        isFinal: true,
        source: "asr_final",
      }),
      env.post("/voice/approval/decide", {
        voiceSessionId: "vs-race",
        windowId: prompt.windowId,
        threadId: DEFAULT_MAIN_THREAD_ID,
        approvalId: pending.id,
        digest: pending.digest,
        transcript: "Approve once",
        isFinal: true,
        source: "asr_final",
      }),
    ]);
    const statuses = [race1.status, race2.status].sort();
    expect(statuses).toEqual([200, 409]);
    await ws.next(agentFinished);
    expect(env.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });

  it("supports asking what is allowed, revoking, restoring default, always ask, ambiguity clarification, and unauthorized refusals by voice", async () => {
    const env = await setup({ createMember: true });
    env.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: true },
    );

    const ws = await connectWs(env.server.port, env.ownerToken);
    clients.push(ws);
    await ws.next(isSnapshot);

    // Save a scoped rule via pending approval in Italian!
    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "turn-it",
        text: "Salva nota",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));
    const pRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-rules",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      language: "it",
    });
    const prompt = VoiceApprovalPromptResponseSchema.parse(await pRes.json());
    const dRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-rules",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "Approvalo e non chiedermelo più per questa azione",
      isFinal: true,
      source: "asr_final",
      language: "it",
      speak: true,
    });
    expect(dRes.status).toBe(200);
    await ws.next(agentFinished);

    // 1) Ask "Cosa è permesso?" in Italian & "What is allowed?" in English.
    const listItRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Cosa è permesso?",
      isFinal: true,
      source: "asr_final",
    });
    const listIt = VoiceRuleCommandResponseSchema.parse(await listItRes.json());
    expect(listIt.handled).toBe(true);
    expect(listIt.status).toBe("listed");
    expect(listIt.preferences).toHaveLength(1);
    expect(listIt.sentences?.some((s) => s.audio !== null)).toBe(true);

    // Non-owner does not see owner's private preference and cannot mutate owner rules.
    const memberListRes = await env.post(
      "/voice/approval/rules",
      {
        voiceSessionId: "vs-member",
        transcript: "What is allowed?",
        isFinal: true,
        source: "asr_final",
      },
      env.memberToken,
    );
    const memberList = VoiceRuleCommandResponseSchema.parse(await memberListRes.json());
    expect(memberList.preferences).toEqual([]);

    const historyBeforeUnauthorized = env.store.approvals.history({
      id: "owner",
      owner: true,
    }).length;
    const unauthRevokeRes = await env.post(
      "/voice/approval/rules",
      {
        voiceSessionId: "vs-member",
        transcript: "Revoke owner's rule for Save a note",
        isFinal: true,
        source: "asr_final",
      },
      env.memberToken,
    );
    expect(unauthRevokeRes.status).toBe(403);
    const unauthGrantRes = await env.post(
      "/voice/approval/rules",
      {
        voiceSessionId: "vs-member",
        transcript: "Allow standing approval for Save a note",
        isFinal: true,
        source: "asr_final",
      },
      env.memberToken,
    );
    expect(unauthGrantRes.status).toBe(403);
    // Partial / untrusted / muted / playback-interruption guard
    const partialRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Revoke the rule for Save a note",
      isFinal: false,
      source: "asr_final",
    });
    expect(partialRes.status).toBe(409);
    const untrustedRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Revoke the rule for Save a note",
      isFinal: true,
      source: "ambient_playback",
    });
    expect(untrustedRes.status).toBe(409);
    expect(env.store.approvals.history({ id: "owner", owner: true }).length).toBe(
      historyBeforeUnauthorized,
    );

    // Add a second preference so ambiguity clarification can be exercised.
    env.store.approvals.change(
      { id: "owner", owner: true },
      {
        kind: "action_preference",
        tool: "alfred_save_note",
        agentId: "main",
        target: null,
        conditions: { text: "Buy coffee" },
        choice: "remember",
      },
    );
    const clarifyRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Revoke the rule for Save a note",
      isFinal: true,
      source: "asr_final",
    });
    const clarify = VoiceRuleCommandResponseSchema.parse(await clarifyRes.json());
    expect(clarify.status).toBe("clarify");
    expect(clarify.matches).toHaveLength(2);
    expect(env.store.approvals.actionPreferences({ id: "owner", owner: true })).toHaveLength(2);

    // 2) Switch "Buy stamps" rule to Always ask by voice ("Chiedi sempre per Save a note Buy stamps").
    // Grant broader standing approval first to confirm Always ask still overrides broader grants!
    env.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_approval", tool: "alfred_save_note", granted: true },
    );
    const alwaysAskRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Chiedi sempre per Save a note stamps",
      isFinal: true,
      source: "asr_final",
      language: "it",
    });
    const alwaysAsk = VoiceRuleCommandResponseSchema.parse(await alwaysAskRes.json());
    expect(alwaysAsk.ok).toBe(true);
    expect(alwaysAsk.status).toBe("applied");
    expect(alwaysAsk.ruleChange?.to).toBe("always_ask");
    expect(alwaysAsk.ruleChange?.channel).toBe("voice");
    expect(
      env.store.approvals.route("owner", "alfred_save_note", "write", false, {
        agentId: "main",
        arguments: { text: "Buy stamps" },
      }).ask,
    ).toBe(true);

    // 3) Revoke / restore default on "Buy coffee" by voice -> removed and audit entry records channel: "voice".
    const revokeCoffeeRes = await env.post("/voice/approval/rules", {
      voiceSessionId: "vs-rules",
      transcript: "Restore default for Save a note coffee",
      isFinal: true,
      source: "asr_final",
      language: "en",
    });
    const revokeCoffee = VoiceRuleCommandResponseSchema.parse(await revokeCoffeeRes.json());
    expect(revokeCoffee.ok).toBe(true);
    expect(revokeCoffee.status).toBe("applied");
    expect(revokeCoffee.ruleChange?.channel).toBe("voice");
    expect(revokeCoffee.ruleChange?.to).toBeNull();
    expect(
      env.store.approvals
        .actionPreferences({ id: "owner", owner: true })
        .some((p) => p.scope.conditions.text === "Buy coffee"),
    ).toBe(false);
  });

  it("refuses combined spoken remember without half-executing if Owner disables standing_allowed after prompt opened", async () => {
    const env = await setup();
    env.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: true },
    );

    const ws = await connectWs(env.server.port, env.ownerToken);
    clients.push(ws);
    await ws.next(isSnapshot);

    ws.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "turn-policy-race",
        text: "Save stamps",
      }),
    );
    const pending = approvalOf(await ws.next(isPendingApproval));

    const promptRes = await env.post("/voice/approval/prompt", {
      voiceSessionId: "vs-policy",
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      language: "en",
    });
    const prompt = VoiceApprovalPromptResponseSchema.parse(await promptRes.json());
    expect(prompt.promptText).toContain("don't ask again");

    // Owner disables standing_allowed AFTER the prompt was read out!
    env.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: false },
    );

    const decideRes = await env.post("/voice/approval/decide", {
      voiceSessionId: "vs-policy",
      windowId: prompt.windowId,
      threadId: DEFAULT_MAIN_THREAD_ID,
      approvalId: pending.id,
      digest: pending.digest,
      transcript: "Approve it and don't ask me again",
      isFinal: true,
      source: "asr_final",
      language: "en",
    });
    expect(decideRes.status).toBe(409);
    const decided = VoiceApprovalDecisionResponseSchema.parse(await decideRes.json());
    expect(decided.accepted).toBe(false);
    expect(decided.reason).toBe("remember_forbidden");
    expect(decided.clarify).toBe(true);
    expect(env.store.demoNotes.list("owner")).toEqual([]);
    expect(env.store.approvals.pendingFor("owner", pending.id)).toBeDefined();
  });
});
