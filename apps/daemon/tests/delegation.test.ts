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
  type Tool,
} from "@earendil-works/pi-ai";
import {
  AgentListSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type AgentSummary,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-delegation-owner-password";
const DELEGATED_THREAD = "delegated:shopping:main";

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

function threadOf(message: DaemonMessage): ThreadSnapshot {
  if (message.type !== "snapshot") throw new Error(`expected a snapshot, got ${message.type}`);
  return message.thread;
}

function toolResult(context: AiContext, callId: string): { text: string; isError: boolean } {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return { text: "", isError: false };
  return {
    text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    isError: result.isError,
  };
}

/** The Tools a request offers the model. */
function offeredTools(context: AiContext): Tool[] {
  return context.messages.flatMap((message) =>
    message.role === "system" ? (message.toolsAdded ?? []) : [],
  );
}

function userTexts(context: AiContext): string[] {
  return context.messages.flatMap((message) =>
    message.role === "user" && typeof message.content === "string" ? [message.content] : [],
  );
}

function agentFile(fields: Record<string, string>, instructions: string): string {
  const frontmatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${instructions}\n`;
}

function shoppingFile(share: "full" | "summary" | "never"): string {
  return agentFile(
    {
      name: "Shopping",
      description: "Keeps the Profile's Shopping Lists.",
      model: "faux-shopping/shopping",
      modules: "[shopping-list]",
      shareWithMainAgent: share,
    },
    "You keep the Profile's Shopping Lists.",
  );
}

const delegate = (question: string, id: string) =>
  fauxAssistantMessage(fauxToolCall("delegate", { agent: "shopping", question }, { id }), {
    stopReason: "toolUse",
  });

describe("Delegation to a Subagent", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function newDir(agents: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "alfred-delegation-"));
    dirs.push(dir);
    mkdirSync(join(dir, "agents"), { recursive: true });
    for (const [file, content] of Object.entries(agents)) {
      writeFileSync(join(dir, "agents", file), content);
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

  async function startDaemon(
    dir: string,
    script: { main?: FauxResponseStep[]; shopping?: FauxResponseStep[] },
  ) {
    const main = fauxProvider({
      api: "faux-main",
      provider: "faux-main",
      models: [{ id: "main" }],
      tokensPerSecond: 10_000,
    });
    main.setResponses(script.main ?? []);
    const shopping = fauxProvider({
      api: "faux-shopping",
      provider: "faux-shopping",
      models: [{ id: "shopping" }],
      tokensPerSecond: 10_000,
    });
    shopping.setResponses(script.shopping ?? []);
    const models = createModels();
    models.setProvider(main.provider);
    models.setProvider(shopping.provider);
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          ...(agent.definition.modules.includes("shopping-list")
            ? { shoppingLists: { store, profileId } }
            : {}),
          approvals: { store: store.approvals, profileId },
        }),
      { mainAgentPath: () => join(dir, "test-main-agent.md") },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    profiles.store.setShoppingListEnabled(true);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;
    const signIn = await fetch(`${origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const token = ProfileSessionSchema.parse(await signIn.json()).token;
    return {
      shopping,
      async agents(): Promise<AgentSummary[]> {
        const response = await fetch(`${origin}/auth/agents`, {
          headers: { authorization: `Bearer ${token}` },
        });
        return AgentListSchema.parse(await response.json()).agents;
      },
      async open(threadId?: string) {
        const client = await connect(port, token, threadId);
        clients.push(client);
        return client;
      },
      /** Send a message in the Main Agent Thread and return the Main Agent's reply. */
      async ask(text: string, requestId: string): Promise<string> {
        const thread = await this.open();
        await thread.next(isSnapshot);
        thread.send(createSubmitMessage({ threadId: "main", requestId, text }));
        return agentReply(thread);
      },
    };
  }

  it("offers only the Main Agent a delegate Tool listing the Subagents it may ask", async () => {
    const offered: Record<string, Tool[]> = {};
    const dir = newDir({
      "shopping.md": shoppingFile("summary"),
      "diary.md": agentFile(
        {
          name: "Diary",
          description: "Keeps a private diary.",
          model: "faux-shopping/shopping",
          shareWithMainAgent: "never",
        },
        "You keep a diary.",
      ),
    });
    const daemon = await startDaemon(dir, {
      main: [
        (context: AiContext) => {
          offered.main = offeredTools(context);
          return delegate("Is tea on the list?", "d1");
        },
        fauxAssistantMessage("Done."),
      ],
      shopping: [
        (context: AiContext) => {
          offered.shopping = offeredTools(context);
          return fauxAssistantMessage("Tea is on the list.");
        },
      ],
    });

    await daemon.ask("Is tea on the Shopping List?", "req-1");

    const tool = offered.main?.find((candidate) => candidate.name === "delegate");
    expect(tool?.description).toContain("shopping (Shopping): Keeps the Profile's Shopping Lists.");
    expect(tool?.description).not.toContain("diary");
    expect(JSON.stringify(tool?.parameters)).not.toContain("diary");
    expect(offered.shopping?.map((candidate) => candidate.name)).not.toContain("delegate");

    const agents = await daemon.agents();
    expect(agents.find((agent) => agent.id === "shopping")?.delegatedThreadId).toBe(
      DELEGATED_THREAD,
    );
    expect(agents.find((agent) => agent.id === "diary")?.delegatedThreadId).toBeUndefined();
  });

  it("gives the Main Agent only the final answer of a summary Subagent", async () => {
    const dir = newDir({ "shopping.md": shoppingFile("summary") });
    const daemon = await startDaemon(dir, {
      main: [
        delegate("Which lists are there?", "d1"),
        (context: AiContext) =>
          fauxAssistantMessage(`Shopping said: ${toolResult(context, "d1").text}`),
      ],
      shopping: [
        fauxAssistantMessage(fauxToolCall("shopping_list_find", {}, { id: "f1" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("There is the shared list."),
      ],
    });

    expect(await daemon.ask("Which Shopping Lists do I have?", "req-1")).toBe(
      "Shopping said: There is the shared list.",
    );
  });

  it("gives the Main Agent the Subagent's Tool results too when it shares full", async () => {
    const dir = newDir({ "shopping.md": shoppingFile("full") });
    let received = "";
    const daemon = await startDaemon(dir, {
      main: [
        delegate("Which lists are there?", "d1"),
        (context: AiContext) => {
          received = toolResult(context, "d1").text;
          return fauxAssistantMessage("Done.");
        },
      ],
      shopping: [
        (context: AiContext) => {
          expect(userTexts(context)).toEqual(["Which lists are there?"]);
          return fauxAssistantMessage(fauxToolCall("shopping_list_find", {}, { id: "f1" }), {
            stopReason: "toolUse",
          });
        },
        (context: AiContext) =>
          fauxAssistantMessage(`Lists found: ${toolResult(context, "f1").text}`),
      ],
    });

    await daemon.ask("Which Shopping Lists do I have?", "req-1");
    expect(received).toMatch(/^Lists found: .+\n\nTool results:\n- shopping_list_find: .+/s);
  });

  it("asks follow-ups in the same read-only delegated Thread, which the Profile can open", async () => {
    const dir = newDir({ "shopping.md": shoppingFile("summary") });
    const daemon = await startDaemon(dir, {
      main: [
        delegate("Is tea on the list?", "d1"),
        fauxAssistantMessage("Tea is there."),
        delegate("And milk?", "d2"),
        (context: AiContext) => fauxAssistantMessage(toolResult(context, "d2").text),
      ],
      shopping: [
        fauxAssistantMessage("Yes, tea is on the list."),
        (context: AiContext) =>
          fauxAssistantMessage(`Earlier you asked: ${userTexts(context).join(" | ")}`),
      ],
    });

    await daemon.ask("Is tea on the Shopping List?", "req-1");
    expect(await daemon.ask("And milk?", "req-2")).toBe(
      "Earlier you asked: Is tea on the list? | And milk?",
    );

    const delegated = await daemon.open(DELEGATED_THREAD);
    const thread = threadOf(await delegated.next(isSnapshot));
    expect(thread).toMatchObject({
      id: DELEGATED_THREAD,
      agentId: "shopping",
      agentName: "Shopping",
      kind: "delegated",
      delegatedFrom: "main",
    });
    expect(thread.messages.map((message) => [message.role, message.text])).toEqual([
      ["owner", "Is tea on the list?"],
      ["agent", "Yes, tea is on the list."],
      ["owner", "And milk?"],
      ["agent", "Earlier you asked: Is tea on the list? | And milk?"],
    ]);

    // The Subagent's direct Thread with the Profile stays apart.
    const direct = threadOf(await (await daemon.open("direct:shopping")).next(isSnapshot));
    expect(direct.messages).toEqual([]);

    delegated.send(
      createSubmitMessage({ threadId: DELEGATED_THREAD, requestId: "req-x", text: "Hello" }),
    );
    expect(await delegated.next((m) => m.type === "error")).toMatchObject({
      code: "invalid_state",
      requestId: "req-x",
    });
  });

  it("returns a Subagent failure to the Main Agent as the Tool's error, without retrying", async () => {
    const dir = newDir({ "shopping.md": shoppingFile("summary") });
    let result = { text: "", isError: false };
    const daemon = await startDaemon(dir, {
      main: [
        delegate("Is tea on the list?", "d1"),
        (context: AiContext) => {
          result = toolResult(context, "d1");
          return fauxAssistantMessage("Shopping could not help.");
        },
      ],
      shopping: [
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "The model is down." }),
      ],
    });

    expect(await daemon.ask("Is tea on the Shopping List?", "req-1")).toBe(
      "Shopping could not help.",
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Shopping could not answer");
    expect(daemon.shopping.state.callCount).toBe(1);
  });
});
