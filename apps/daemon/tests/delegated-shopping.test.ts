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

const OWNER_PASSWORD = "example-delegated-shopping-password";
const SHOPPING_THREAD = "delegated:shopping:main";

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

const askShopping = fauxAssistantMessage(
  fauxToolCall(
    "delegate",
    { agent: "shopping", question: "Add tea to the shared list." },
    {
      id: "d1",
    },
  ),
  { stopReason: "toolUse" },
);

const addTea = fauxAssistantMessage(
  fauxToolCall("shopping_list_add_batch", { listId: "shared", items: ["Tea"] }, { id: "b1" }),
  { stopReason: "toolUse" },
);

const shoppingReplies = (context: AiContext) =>
  fauxAssistantMessage(`Result: ${toolResultText(context, "b1")}`);

const mainReplies = (context: AiContext) =>
  fauxAssistantMessage(`Shopping said: ${toolResultText(context, "d1")}`);

interface Script {
  main?: FauxResponseStep[];
  shopping?: FauxResponseStep[];
}

describe("A Shopping List batch the Main Agent delegates to the Shopping Subagent", () => {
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
    const dir = mkdtempSync(join(tmpdir(), "alfred-delegated-shopping-"));
    dirs.push(dir);
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(
      join(dir, "agents", "shopping.md"),
      agentFile(
        {
          name: "Shopping",
          description: "Keeps the Profile's Shopping Lists.",
          model: "faux-shopping/shopping",
          modules: "[shopping-list]",
          shareWithMainAgent: "summary",
        },
        "You keep the Profile's Shopping Lists.",
      ),
    );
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
    const provider = (id: "main" | "shopping") => {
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
    const fauxes = { main: provider("main"), shopping: provider("shopping") };
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, profileId },
        }),
      { mainAgentPath: () => join(dir, "test-main-agent.md") },
    );
    if (firstStart) {
      await profiles.store.bootstrap("owner", OWNER_PASSWORD);
      profiles.store.setShoppingListEnabled(true);
    }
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

  const items = (store: { shoppingListItems(listId?: string): { text: string }[] }) =>
    store.shoppingListItems("shared").map((item) => item.text);

  it("keeps the Main Agent waiting until the batch's Approval is answered, then adds it once", async () => {
    const daemon = await startDaemon(newDir(), {
      main: [askShopping, mainReplies],
      shopping: [addTea, shoppingReplies],
    });
    const { client: main } = await daemon.open();
    main.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Tea, please." }));

    const pending = approvalOf(await main.next(approvalWithStatus("pending")));
    expect(pending).toMatchObject({
      agentId: "shopping",
      agentName: "Shopping",
      threadId: SHOPPING_THREAD,
      delegatedFrom: "main",
      tool: "shopping_list_add_batch",
    });
    // The Subagent's batch call waits for the answer, and so does the Main Agent's `delegate`.
    const waiting = await daemon.snapshot(SHOPPING_THREAD);
    expect(waiting.status).toBe("streaming");
    expect(daemon.shopping.state.callCount).toBe(1);
    expect(daemon.main.state.callCount).toBe(1);
    expect(items(daemon.store)).toEqual([]);

    approve(main, pending);

    expect(await agentReply(main)).toBe(
      "Shopping said: Result: Added 1 items to the Shopping List.",
    );
    expect(items(daemon.store)).toEqual(["Tea"]);
    expect(daemon.shopping.state.callCount).toBe(2);
  });

  it("cancels the batch's Approval when the Profile stops the Main Agent", async () => {
    const daemon = await startDaemon(newDir(), {
      main: [askShopping, fauxAssistantMessage("Never asked: the turn was stopped.")],
      shopping: [addTea, fauxAssistantMessage("Never asked: the Delegation was cancelled.")],
    });
    const { client: main } = await daemon.open();
    main.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Tea, please." }));
    const pending = approvalOf(await main.next(approvalWithStatus("pending")));

    main.send(createStopMessage({ threadId: "main" }));

    expect(approvalOf(await main.next(approvalWithStatus("cancelled"))).id).toBe(pending.id);
    expect((await daemon.snapshot("main")).approvals).toEqual([]);
    approve(main, pending);
    expect(await main.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
    // The batch is withdrawn from the Shopping List Page too, and nothing was added.
    expect(daemon.store.shoppingListOperations("owner")).toEqual([]);
    expect(items(daemon.store)).toEqual([]);
    expect(daemon.shopping.state.callCount).toBe(1);
    expect(daemon.main.state.callCount).toBe(1);
  });

  it("finishes the turn after a restart while the batch's Approval waits, adding it once", async () => {
    const dir = newDir();
    const before = await startDaemon(dir, { main: [askShopping], shopping: [addTea] });
    const { client } = await before.open();
    client.send(
      createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Tea, please." }),
    );
    const pending = approvalOf(await client.next(approvalWithStatus("pending")));
    await stopDaemon();

    const after = await startDaemon(
      dir,
      { main: [mainReplies], shopping: [shoppingReplies] },
      false,
    );
    const { client: main, thread } = await after.open();
    expect(thread.approvals?.map((approval) => approval.id)).toEqual([pending.id]);
    approve(main, pending);

    expect(await agentReply(main)).toBe(
      "Shopping said: Result: Added 1 items to the Shopping List.",
    );
    expect(items(after.store)).toEqual(["Tea"]);
    expect(after.shopping.state.callCount).toBe(1);
  });
});
