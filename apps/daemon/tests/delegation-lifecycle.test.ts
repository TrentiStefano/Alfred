import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ProfileSessionSchema,
  createHelloMessage,
  createStopMessage,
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

const OWNER_PASSWORD = "example-delegation-lifecycle-password";
const NOTES_THREAD = "delegated:notes:main";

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

/** The text of the last question the Agent was asked in `context`. */
function lastQuestion(context: AiContext): string {
  const asked = context.messages.filter((message) => message.role === "user").at(-1);
  if (asked === undefined) return "";
  return typeof asked.content === "string"
    ? asked.content
    : asked.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Everything said so far in `context`, to check what an Agent already knew when it was asked. */
function transcript(context: AiContext): string {
  return JSON.stringify(context.messages);
}

function agentFile(fields: Record<string, string>, instructions: string): string {
  const frontmatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${instructions}\n`;
}

const ask = (agent: string, question: string, id: string) =>
  fauxToolCall("delegate", { agent, question }, { id });

const callTool = (name: string, text: string, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, { text }, { id }), { stopReason: "toolUse" });

/** A promise with its resolver, to hold a scripted model step until another one has run. */
function gate(): { opened: Promise<void>; open(): void } {
  const opens: (() => void)[] = [];
  const opened = new Promise<void>((resolve) => {
    opens.push(resolve);
  });
  return {
    opened,
    open: () => {
      for (const open of opens) open();
    },
  };
}

interface Script {
  main?: FauxResponseStep[];
  notes?: FauxResponseStep[];
  research?: FauxResponseStep[];
}

describe("Delegation under concurrency, Stop and restarts", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await stopDaemon();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function stopDaemon(): Promise<void> {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
  }

  function newDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "alfred-delegation-lifecycle-"));
    dirs.push(dir);
    mkdirSync(join(dir, "agents"), { recursive: true });
    for (const [id, name] of [
      ["notes", "Notes"],
      ["research", "Research"],
    ] as const) {
      writeFileSync(
        join(dir, "agents", `${id}.md`),
        agentFile(
          {
            name,
            description: `The ${name} Subagent.`,
            model: `faux-${id}/${id}`,
            shareWithMainAgent: "summary",
          },
          `You are the ${name} Subagent.`,
        ),
      );
    }
    writeFileSync(
      join(dir, "test-main-agent.md"),
      agentFile(
        { name: "Alfred", description: "The Main Agent.", model: "faux-main/main" },
        "You are the Main Agent.",
      ),
    );
    return dir;
  }

  async function startDaemon(dir: string, script: Script, firstStart = true) {
    const models = createModels();
    const provider = (id: "main" | "notes" | "research") => {
      const faux = fauxProvider({
        api: `faux-${id}`,
        provider: `faux-${id}`,
        models: [{ id }],
        tokensPerSecond: 10_000,
      });
      faux.setResponses(script[id] ?? []);
      models.setProvider(faux.provider);
      return faux;
    };
    const fauxes = {
      main: provider("main"),
      notes: provider("notes"),
      research: provider("research"),
    };
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          // Only Subagents get the demo note Tools, so only a delegated call can write.
          approvals: {
            store: store.approvals,
            ...(agent.kind === "sub" ? { notes: store.demoNotes } : {}),
            profileId,
          },
        }),
      { mainAgentPath: () => join(dir, "test-main-agent.md") },
    );
    if (firstStart) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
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
    return {
      ...fauxes,
      store: profiles.store,
      open,
      /** The Thread as a device that opens it now first sees it. */
      snapshot: async (threadId: string): Promise<ThreadSnapshot> => (await open(threadId)).thread,
    };
  }

  function approve(client: Client, approval: Approval) {
    client.send({
      type: "approval_decision",
      requestId: `req-approve-${approval.id}`,
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
  }

  it("asks different Subagents at once, each answering its own question", async () => {
    // Each Subagent's answer waits until the other has been asked: one after the other never ends.
    const notesAsked = gate();
    const researchAsked = gate();
    const daemon = await startDaemon(newDir(), {
      main: [
        fauxAssistantMessage(
          [ask("notes", "What did I note?", "d1"), ask("research", "What is new?", "d2")],
          { stopReason: "toolUse" },
        ),
        (context: AiContext) =>
          fauxAssistantMessage(
            `Notes: ${toolResultText(context, "d1")} Research: ${toolResultText(context, "d2")}`,
          ),
      ],
      notes: [
        async (context: AiContext) => {
          notesAsked.open();
          await researchAsked.opened;
          return fauxAssistantMessage(`Notes answers "${lastQuestion(context)}"`);
        },
      ],
      research: [
        async (context: AiContext) => {
          researchAsked.open();
          await notesAsked.opened;
          return fauxAssistantMessage(`Research answers "${lastQuestion(context)}"`);
        },
      ],
    });
    const { client } = await daemon.open();
    client.send(
      createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Catch me up." }),
    );

    expect(await agentReply(client)).toBe(
      'Notes: Notes answers "What did I note?" Research: Research answers "What is new?"',
    );
  });

  it("has one Subagent answer two delegated questions one after the other", async () => {
    let secondKnew = "";
    const daemon = await startDaemon(newDir(), {
      main: [
        fauxAssistantMessage(
          [ask("notes", "First question?", "d1"), ask("notes", "Second question?", "d2")],
          { stopReason: "toolUse" },
        ),
        (context: AiContext) =>
          fauxAssistantMessage(
            `1: ${toolResultText(context, "d1")} 2: ${toolResultText(context, "d2")}`,
          ),
      ],
      notes: [
        (context: AiContext) => fauxAssistantMessage(`Answer to ${lastQuestion(context)}`),
        (context: AiContext) => {
          secondKnew = transcript(context);
          return fauxAssistantMessage(`Answer to ${lastQuestion(context)}`);
        },
      ],
    });
    const { client } = await daemon.open();
    client.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Two things." }));

    expect(await agentReply(client)).toBe(
      "1: Answer to First question? 2: Answer to Second question?",
    );
    // The later question was asked only once the earlier one was answered, in the same Thread.
    expect(daemon.notes.state.callCount).toBe(2);
    expect(secondKnew).toMatch(/Answer to (First|Second) question\?/);
    const delegated = await daemon.snapshot(NOTES_THREAD);
    expect(delegated.messages.map((message) => message.role)).toEqual([
      "owner",
      "agent",
      "owner",
      "agent",
    ]);
  });

  it("cancels the turn's Delegations and their Approvals when the Profile stops the Main Agent", async () => {
    const daemon = await startDaemon(newDir(), {
      main: [
        fauxAssistantMessage(
          [ask("notes", "Save a note to buy stamps.", "d1"), ask("notes", "And glue?", "d2")],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Never asked: the turn was stopped."),
      ],
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        fauxAssistantMessage("Never asked: the Delegation was cancelled."),
      ],
    });
    const { client: main } = await daemon.open();
    const { client: delegated } = await daemon.open(NOTES_THREAD);
    main.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Stamps, glue." }));
    const pending = approvalOf(await main.next(approvalWithStatus("pending")));
    expect(pending).toMatchObject({ agentId: "notes", threadId: NOTES_THREAD });

    main.send(createStopMessage({ threadId: "main" }));

    expect(approvalOf(await main.next(approvalWithStatus("cancelled"))).id).toBe(pending.id);
    expect(approvalOf(await delegated.next(approvalWithStatus("cancelled"))).id).toBe(pending.id);
    // The inbox no longer holds it, wherever a device opens, and it can no longer be answered.
    for (const threadId of ["main", NOTES_THREAD]) {
      expect((await daemon.snapshot(threadId)).approvals).toEqual([]);
    }
    approve(main, pending);
    expect(await main.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
    // Neither Agent works on: the queued second question was never asked, nothing was written.
    await expect
      .poll(async () => (await daemon.snapshot(NOTES_THREAD)).status)
      .not.toBe("streaming");
    expect((await daemon.snapshot(NOTES_THREAD)).queued).toBeUndefined();
    // The status line cleared with the turn.
    const stopped = await daemon.snapshot("main");
    expect(stopped.status).not.toBe("streaming");
    expect(stopped.activity).toBeUndefined();
    expect(daemon.notes.state.callCount).toBe(1);
    expect(daemon.main.state.callCount).toBe(1);
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });

  it("refuses to stop a read-only delegated Thread", async () => {
    const daemon = await startDaemon(newDir(), {});
    const { client } = await daemon.open(NOTES_THREAD);
    client.send(createStopMessage({ threadId: NOTES_THREAD }));
    expect(await client.next((m) => m.type === "error")).toMatchObject({
      code: "invalid_state",
      threadId: NOTES_THREAD,
    });
  });

  it("finishes the turn after a restart while the Subagent's Approval waits, writing once", async () => {
    const dir = newDir();
    const reply = (context: AiContext) =>
      fauxAssistantMessage(`Notes said: ${toolResultText(context, "d1")}`);
    const before = await startDaemon(dir, {
      main: [
        fauxAssistantMessage(ask("notes", "Save a note to buy stamps.", "d1"), {
          stopReason: "toolUse",
        }),
      ],
      notes: [callTool("alfred_save_note", "Buy stamps", "n1")],
    });
    const { client } = await before.open();
    client.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Stamps." }));
    const pending = approvalOf(await client.next(approvalWithStatus("pending")));
    await stopDaemon();

    const after = await startDaemon(
      dir,
      {
        main: [reply],
        notes: [(context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1"))],
      },
      false,
    );
    const { client: main, thread } = await after.open();
    expect(thread.approvals?.map((approval) => approval.id)).toEqual([pending.id]);
    approve(main, pending);

    expect(await agentReply(main)).toBe("Notes said: Saved the note: Buy stamps");
    expect(after.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
    expect(after.notes.state.callCount).toBe(1);
  });

  it("finishes the turn after a restart while the Subagent answers, without writing twice", async () => {
    const dir = newDir();
    const answering = gate();
    const before = await startDaemon(dir, {
      main: [
        fauxAssistantMessage(ask("notes", "Save a note to buy stamps.", "d1"), {
          stopReason: "toolUse",
        }),
      ],
      notes: [
        callTool("alfred_save_note", "Buy stamps", "n1"),
        // The Subagent is still answering, after its write ran, when the daemon goes down.
        (_context: AiContext, options) =>
          new Promise((_resolve, reject) => {
            answering.open();
            options?.signal?.addEventListener("abort", () => {
              reject(new Error("The daemon stopped."));
            });
          }),
      ],
    });
    const owner = { id: "owner", owner: true };
    const tool = "alfred_save_note";
    before.store.approvals.change(owner, { kind: "standing_allowed", tool, allowed: true });
    before.store.approvals.change(owner, { kind: "standing_approval", tool, granted: true });
    const { client } = await before.open();
    client.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Stamps." }));
    await answering.opened;
    expect(before.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
    await stopDaemon();

    const after = await startDaemon(
      dir,
      {
        main: [
          (context: AiContext) =>
            fauxAssistantMessage(`Notes said: ${toolResultText(context, "d1")}`),
        ],
        notes: [(context: AiContext) => fauxAssistantMessage(toolResultText(context, "n1"))],
      },
      false,
    );
    const { client: main } = await after.open();

    expect(await agentReply(main)).toBe("Notes said: Saved the note: Buy stamps");
    expect(after.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
    expect(after.main.state.callCount).toBe(1);
  });
});
