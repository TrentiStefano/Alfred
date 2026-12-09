import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-handoff-owner-password";
const MEMBER = "example-member";
const MEMBER_PASSWORD = "example-handoff-member-password";
const BRIEF = "Plan the weekly shop: tea, oats and apples.";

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

/** Waits until the Agent's final reply of the turn is complete. */
async function agentFinished(client: Client, text: string): Promise<void> {
  const started = await client.next(
    (m) => m.type === "delta" && m.event.kind === "text_delta" && m.event.delta.includes(text),
  );
  const messageId =
    started.type === "delta" && started.event.kind === "text_delta" ? started.event.messageId : "";
  await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId === messageId,
  );
}

function threadOf(message: DaemonMessage): ThreadSnapshot {
  if (message.type !== "snapshot") throw new Error(`expected a snapshot, got ${message.type}`);
  return message.thread;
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

const SHOPPING_FILE = agentFile(
  {
    name: "Shopping",
    description: "Keeps the Profile's Shopping Lists.",
    model: "faux-sub/sub",
    shareWithMainAgent: "never",
  },
  "You keep the Profile's Shopping Lists.",
);

describe("Handoff suggestions from the Main Agent", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function newDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "alfred-handoff-"));
    dirs.push(dir);
    return dir;
  }

  function writeAgent(agentsDir: string, fileName: string, content: string): void {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, fileName), content);
  }

  /** Start a daemon on `dir` whose Main Agent and Subagents answer from their own scripts. */
  async function startDaemon(
    dir: string,
    script: { main?: FauxResponseStep[]; sub?: FauxResponseStep[] } = {},
    setup: { firstStart?: boolean } = {},
  ) {
    const main = fauxProvider({
      api: "faux-main",
      provider: "faux-main",
      models: [{ id: "main" }],
      tokensPerSecond: 10_000,
    });
    main.setResponses(script.main ?? []);
    const sub = fauxProvider({
      api: "faux-sub",
      provider: "faux-sub",
      models: [{ id: "sub" }],
      tokensPerSecond: 10_000,
    });
    sub.setResponses(script.sub ?? []);
    const models = createModels();
    models.setProvider(main.provider);
    models.setProvider(sub.provider);
    const mainAgentPath = join(dir, "test-main-agent.md");
    writeFileSync(
      mainAgentPath,
      agentFile(
        { name: "Alfred", description: "The Main Agent.", model: "faux-main/main" },
        "You are the Main Agent.",
      ),
    );
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          approvals: { store: store.approvals, profileId },
        }),
      { mainAgentPath: () => mainAgentPath },
    );
    if (setup.firstStart !== false) {
      await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    }
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;

    async function post(path: string, token: string | undefined, body: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const json: unknown = await response.json();
      return json;
    }

    async function signIn(username: string, password: string): Promise<string> {
      return ProfileSessionSchema.parse(
        await post("/auth/sign-in", undefined, { username, password }),
      ).token;
    }

    const ownerToken = await signIn("owner", OWNER_PASSWORD);
    return {
      ownerToken,
      post,
      signIn,
      async open(token: string, threadId?: string) {
        const client = await connect(port, token, threadId);
        clients.push(client);
        return client;
      },
    };
  }

  async function stopDaemon(): Promise<void> {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
  }

  it("shows a Handoff to a never-sharing Subagent in the Main Agent Thread without sending anything", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    let offered = "";
    const daemon = await startDaemon(dir, {
      main: [
        (context: AiContext) => {
          // The Tool declarations the model sees travel in the system messages.
          offered = JSON.stringify(context.messages.filter((m) => m.role === "system"));
          return fauxAssistantMessage(
            fauxToolCall("suggest_handoff", { agent: "shopping", brief: BRIEF }, { id: "h-1" }),
            { stopReason: "toolUse" },
          );
        },
        (context: AiContext) =>
          fauxAssistantMessage(`Shopping can take this. (${toolResultText(context, "h-1")})`),
      ],
    });

    const mainThread = await daemon.open(daemon.ownerToken);
    await mainThread.next(isSnapshot);
    mainThread.send(
      createSubmitMessage({ threadId: "main", requestId: "req-shop", text: "Plan my shop" }),
    );
    const delta = await mainThread.next((m) => m.type === "delta" && m.event.kind === "handoff");
    expect(delta).toMatchObject({
      threadId: "main",
      event: { kind: "handoff", handoff: { agentId: "shopping", brief: BRIEF } },
    });
    await agentFinished(mainThread, "Shopping can take this.");
    expect(offered).toContain("suggest_handoff");
    expect(offered).toContain("shopping (Shopping): Keeps the Profile's Shopping Lists.");

    const snapshot = threadOf(await (await daemon.open(daemon.ownerToken)).next(isSnapshot));
    expect(snapshot.messages.map((m) => [m.role, m.text, m.handoff])).toEqual([
      ["owner", "Plan my shop", undefined],
      ["agent", "", { agentId: "shopping", brief: BRIEF }],
      ["agent", expect.stringContaining("Shopping can take this."), undefined],
    ]);

    // Nothing reached the Subagent: the Profile sends the brief, or not.
    const direct = threadOf(
      await (await daemon.open(daemon.ownerToken, "direct:shopping")).next(isSnapshot),
    );
    expect(direct.messages).toEqual([]);
  });

  it("rejects a Handoff to an unknown Agent, the Main Agent, or another Profile's Subagent", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    // Create the member, whose data directory then gets its own Subagent.
    const first = await startDaemon(dir);
    await first.post("/auth/profiles", first.ownerToken, {
      username: MEMBER,
      password: "a-temporary-member-password",
    });
    const temporary = await first.signIn(MEMBER, "a-temporary-member-password");
    const member = (await first.post("/auth/password", temporary, {
      password: MEMBER_PASSWORD,
    })) as { token: string };
    await (await first.open(member.token)).next(isSnapshot);
    await stopDaemon();
    const [memberId] = readdirSync(join(dir, "profiles"));
    writeAgent(
      join(dir, "profiles", memberId ?? "", "agents"),
      "garden.md",
      agentFile(
        { name: "Garden", description: "Knows the garden.", model: "faux-sub/sub" },
        "You know the garden.",
      ),
    );

    const results: string[] = [];
    const daemon = await startDaemon(
      dir,
      {
        main: [
          fauxAssistantMessage(
            [
              fauxToolCall("suggest_handoff", { agent: "garden", brief: BRIEF }, { id: "h-1" }),
              fauxToolCall("suggest_handoff", { agent: "main", brief: BRIEF }, { id: "h-2" }),
              fauxToolCall("suggest_handoff", { agent: "nobody", brief: BRIEF }, { id: "h-3" }),
            ],
            { stopReason: "toolUse" },
          ),
          (context: AiContext) => {
            results.push(...["h-1", "h-2", "h-3"].map((id) => toolResultText(context, id)));
            return fauxAssistantMessage("No Handoff then.");
          },
        ],
      },
      { firstStart: false },
    );

    const mainThread = await daemon.open(daemon.ownerToken);
    await mainThread.next(isSnapshot);
    mainThread.send(
      createSubmitMessage({ threadId: "main", requestId: "req-garden", text: "The garden?" }),
    );
    await agentFinished(mainThread, "No Handoff then.");

    expect(results).toHaveLength(3);
    for (const text of results) expect(text).toMatch(/not one of this Profile's Subagents/);
    const snapshot = threadOf(await (await daemon.open(daemon.ownerToken)).next(isSnapshot));
    expect(snapshot.messages.filter((m) => m.handoff !== undefined)).toEqual([]);
  });
});
