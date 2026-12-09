import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-delegated-approval-password";
const DELEGATED_THREAD = "delegated:notes:main";

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string, threadId?: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: {
    match: (message: DaemonMessage) => boolean;
    resolve: (m: DaemonMessage) => void;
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
  ws.send(
    JSON.stringify({
      ...createHelloMessage(),
      sessionToken: token,
      ...(threadId === undefined ? {} : { threadId }),
    }),
  );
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

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";
const approvalWithStatus =
  (status: Approval["status"]) =>
  (m: DaemonMessage): boolean =>
    m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === status;

function approvalOf(message: DaemonMessage): Approval {
  if (message.type !== "delta" || message.event.kind !== "approval") {
    throw new Error(`expected an approval delta, got ${message.type}`);
  }
  return message.event.approval;
}

/** Waits until the Agent's reply in the Thread is complete, and returns its text. */
async function agentReply(client: Client): Promise<string> {
  const started = await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_start" && m.event.role === "agent",
  );
  const messageId =
    started.type === "delta" && started.event.kind === "turn_start" ? started.event.messageId : "";
  let text = "";
  for (;;) {
    const message = await client.next(
      (m) =>
        m.type === "delta" &&
        "messageId" in m.event &&
        m.event.messageId === messageId &&
        (m.event.kind === "text_delta" || m.event.kind === "turn_finish"),
    );
    if (message.type !== "delta") continue;
    if (message.event.kind === "text_delta") text += message.event.delta;
    if (message.event.kind === "turn_finish") return text;
  }
}

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function agentFile(fields: Record<string, string>, instructions: string): string {
  const frontmatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${instructions}\n`;
}

const delegate = (question: string, id: string) =>
  fauxAssistantMessage(fauxToolCall("delegate", { agent: "notes", question }, { id }), {
    stopReason: "toolUse",
  });

const callTool = (name: string, text: string, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, { text }, { id }), { stopReason: "toolUse" });

/** The Main Agent asks the Notes Subagent once, then tells the Profile what the answer was. */
const mainAsksNotes: FauxResponseStep[] = [
  delegate("Save a note to buy stamps.", "d1"),
  (context: AiContext) => fauxAssistantMessage(`Notes said: ${toolResultText(context, "d1")}`),
];

describe("A delegated Tool call that needs an Approval", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(
    script: { main: FauxResponseStep[]; notes: FauxResponseStep[] },
    clock?: { now: number },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-delegated-approvals-"));
    dirs.push(dir);
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(
      join(dir, "agents", "notes.md"),
      agentFile(
        {
          name: "Notes",
          description: "Keeps the Profile's notes.",
          model: "faux-notes/notes",
          shareWithMainAgent: "summary",
        },
        "You keep the Profile's notes.",
      ),
    );
    writeFileSync(
      join(dir, "test-main-agent.md"),
      agentFile(
        { name: "Alfred", description: "The Main Agent.", model: "faux-main/main" },
        "You are the Main Agent.",
      ),
    );
    const main = fauxProvider({
      api: "faux-main",
      provider: "faux-main",
      models: [{ id: "main" }],
      tokensPerSecond: 10_000,
    });
    main.setResponses(script.main);
    const notes = fauxProvider({
      api: "faux-notes",
      provider: "faux-notes",
      models: [{ id: "notes" }],
      tokensPerSecond: 10_000,
    });
    notes.setResponses(script.notes);
    const models = createModels();
    models.setProvider(main.provider);
    models.setProvider(notes.provider);
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          // Only the Subagent gets the demo note Tools, so only a delegated call can make them.
          approvals: {
            store: store.approvals,
            ...(agent.kind === "sub" ? { notes: store.demoNotes } : {}),
            profileId,
          },
        }),
      {
        mainAgentPath: () => join(dir, "test-main-agent.md"),
        ...(clock === undefined ? {} : { now: () => clock.now }),
      },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const port = server.port;
    const signIn = await fetch(`http://127.0.0.1:${String(port)}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const token = ProfileSessionSchema.parse(await signIn.json()).token;
    const open = async (threadId?: string) => {
      const client = await connect(port, token, threadId);
      clients.push(client);
      const snapshot = await client.next(isSnapshot);
      if (snapshot.type !== "snapshot") throw new Error("expected a snapshot");
      return { client, thread: snapshot.thread };
    };
    const mainThread = (await open()).client;
    const delegatedThread = (await open(DELEGATED_THREAD)).client;
    return {
      main,
      store: profiles.store,
      mainThread,
      delegatedThread,
      /** The Thread as a device that opens it now first sees it. */
      snapshot: async (threadId: string): Promise<ThreadSnapshot> => (await open(threadId)).thread,
      /** Ask the Main Agent in its Thread; it delegates to Notes. */
      ask(text: string) {
        mainThread.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text }));
      },
    };
  }

  function answer(
    client: Client,
    approval: Approval,
    decision: "approve" | "reject",
    extra: { requestId?: string; note?: string; password?: string } = {},
  ) {
    client.send({
      type: "approval_decision",
      requestId: extra.requestId ?? `req-${decision}`,
      approvalId: approval.id,
      decision,
      digest: approval.digest,
      ...(extra.note === undefined ? {} : { note: extra.note }),
      ...(extra.password === undefined ? {} : { password: extra.password }),
    });
  }

  it("raises one Approval labelled with the Subagent, in both Threads, and continues once approved", async () => {
    const daemon = await startDaemon({
      main: mainAsksNotes,
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        (context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1")),
      ],
    });
    daemon.ask("Note that I need stamps.");

    const inMain = approvalOf(await daemon.mainThread.next(approvalWithStatus("pending")));
    const inDelegated = approvalOf(
      await daemon.delegatedThread.next(approvalWithStatus("pending")),
    );
    expect(inMain).toMatchObject({
      agentId: "notes",
      agentName: "Notes",
      threadId: DELEGATED_THREAD,
      delegatedFrom: "main",
      tool: "alfred_save_note",
      risk: "write",
      arguments: { text: "Buy stamps" },
    });
    expect(inDelegated).toEqual(inMain);
    // The Main Agent made its `delegate` call and waits: it has not been asked to reply yet.
    expect(daemon.main.state.callCount).toBe(1);

    // A device that opens either Thread the Approval waits in now finds it there. (The Subagent's
    // direct Thread is not one: its app shows the Approval only in the inbox.)
    for (const threadId of ["main", DELEGATED_THREAD]) {
      const waiting = (await daemon.snapshot(threadId)).approvals ?? [];
      expect(waiting.map((approval) => approval.id)).toEqual([inMain.id]);
    }

    answer(daemon.delegatedThread, inMain, "approve");
    expect(approvalOf(await daemon.mainThread.next(approvalWithStatus("approved"))).id).toBe(
      inMain.id,
    );
    expect(await agentReply(daemon.mainThread)).toBe("Notes said: Saved the note: Buy stamps");
    expect(daemon.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });

  it("names the Subagent by the name the Profile gave it", async () => {
    const daemon = await startDaemon({
      main: mainAsksNotes,
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        (context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1")),
      ],
    });
    daemon.store.saveAgentAppearance("owner", "notes", {
      name: "Scribe",
      avatarId: "pair-left",
      ink: "blue",
    });
    daemon.ask("Note that I need stamps.");

    const approval = approvalOf(await daemon.mainThread.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ agentId: "notes", agentName: "Scribe" });
  });

  it("tells the Main Agent about a refusal answered in its own Thread, whatever the Subagent says", async () => {
    let told = "";
    const daemon = await startDaemon({
      main: [
        delegate("Save a note to buy stamps.", "d1"),
        (context: AiContext) => {
          told = toolResultText(context, "d1");
          return fauxAssistantMessage("The note was not saved: you said no.");
        },
      ],
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        fauxAssistantMessage("I could not do that."),
      ],
    });
    daemon.ask("Note that I need stamps.");

    const approval = approvalOf(await daemon.mainThread.next(approvalWithStatus("pending")));
    answer(daemon.mainThread, approval, "reject", { note: "Not now" });
    expect(approvalOf(await daemon.delegatedThread.next(approvalWithStatus("rejected"))).id).toBe(
      approval.id,
    );
    expect(await agentReply(daemon.mainThread)).toBe("The note was not saved: you said no.");
    expect(told).toContain("I could not do that.");
    expect(told).toContain("alfred_save_note");
    expect(told).toContain("The Profile did not approve this call, so it was not run.");
    expect(told).toContain("Not now");
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });

  it("asks for the password before a delegated destructive call runs", async () => {
    const daemon = await startDaemon({
      main: mainAsksNotes,
      notes: [
        callTool("alfred_delete_note", "Buy stamps", "n1"),
        (context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1")),
      ],
    });
    daemon.ask("Delete my stamps note.");

    const approval = approvalOf(await daemon.delegatedThread.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ agentId: "notes", risk: "destructive" });
    answer(daemon.delegatedThread, approval, "approve", { requestId: "req-no-password" });
    expect(await daemon.delegatedThread.next((m) => m.type === "error")).toMatchObject({
      code: "approval_password_required",
      requestId: "req-no-password",
    });
    answer(daemon.delegatedThread, approval, "approve", {
      requestId: "req-password",
      password: OWNER_PASSWORD,
    });
    expect(await agentReply(daemon.mainThread)).toBe("Notes said: Deleted 0 note(s): Buy stamps");
  });

  it("lets the Profile's Standing Approval cover a delegated write call", async () => {
    const daemon = await startDaemon({
      main: mainAsksNotes,
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        (context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1")),
      ],
    });
    const owner = { id: "owner", owner: true };
    const tool = "alfred_save_note";
    daemon.store.approvals.change(owner, { kind: "standing_allowed", tool, allowed: true });
    daemon.store.approvals.change(owner, { kind: "standing_approval", tool, granted: true });
    daemon.ask("Note that I need stamps.");

    expect(await agentReply(daemon.mainThread)).toBe("Notes said: Saved the note: Buy stamps");
    expect((await daemon.snapshot("main")).approvals).toEqual([]);
  });

  it("returns an expired delegated Approval to the Main Agent as a refusal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const clock = { now: Date.now() };
    let told = "";
    const daemon = await startDaemon(
      {
        main: [
          delegate("Save a note to buy stamps.", "d1"),
          (context: AiContext) => {
            told = toolResultText(context, "d1");
            return fauxAssistantMessage("Nobody answered, so the note was not saved.");
          },
        ],
        notes: [
          callTool("alfred_save_note", "Buy stamps", "n1"),
          fauxAssistantMessage("I could not do that."),
        ],
      },
      clock,
    );
    daemon.ask("Note that I need stamps.");
    const approval = approvalOf(await daemon.mainThread.next(approvalWithStatus("pending")));

    clock.now += 7 * 24 * 60 * 60 * 1000;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(approvalOf(await daemon.delegatedThread.next(approvalWithStatus("expired"))).id).toBe(
      approval.id,
    );
    expect(await agentReply(daemon.mainThread)).toBe("Nobody answered, so the note was not saved.");
    expect(told).toContain("expired and the call was not run");
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });
});
