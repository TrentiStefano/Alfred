import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  AgentListSchema,
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type AgentSummary,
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

const OWNER_PASSWORD = "example-subagent-owner-password";
const MEMBER = "example-member";
const MEMBER_PASSWORD = "example-subagent-member-password";
const SHOPPING_THREAD = "direct:shopping";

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
const pendingApproval = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending";

/** Waits until the Agent's reply in the Thread is complete. */
async function agentAnswered(client: Client): Promise<void> {
  const started = await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_start" && m.event.role === "agent",
  );
  const messageId =
    started.type === "delta" && started.event.kind === "turn_start" ? started.event.messageId : "";
  await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId === messageId,
  );
}

function threadOf(message: DaemonMessage): ThreadSnapshot {
  if (message.type !== "snapshot") throw new Error(`expected a snapshot, got ${message.type}`);
  return message.thread;
}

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
    model: "faux-shopping/shopping",
    modules: "[shopping-list]",
  },
  "You keep the Profile's Shopping Lists.",
);

describe("Subagents a Profile talks to directly", () => {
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
    const dir = mkdtempSync(join(tmpdir(), "alfred-subagents-"));
    dirs.push(dir);
    return dir;
  }

  function writeAgent(agentsDir: string, fileName: string, content: string): void {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, fileName), content);
  }

  /** The Main Agent definition every Profile of these daemons uses. */
  function mainAgentPath(dir: string): string {
    const path = join(dir, "test-main-agent.md");
    writeFileSync(
      path,
      agentFile(
        { name: "Alfred", description: "The Main Agent.", model: "faux-main/main" },
        "You are the Main Agent.",
      ),
    );
    return path;
  }

  /** Start a daemon on `dir` whose Agents answer from their own scripted models. */
  async function startDaemon(
    dir: string,
    script: { main?: FauxResponseStep[]; shopping?: FauxResponseStep[] } = {},
    setup: { firstStart?: boolean } = {},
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
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      { mainAgentPath: () => mainAgentPath(dir) },
    );
    if (setup.firstStart !== false) {
      await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    }
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;

    async function request(path: string, token: string, body?: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json: unknown = await response.json();
      return { status: response.status, body: json };
    }

    async function signIn(username: string, password: string): Promise<string> {
      const response = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      return ProfileSessionSchema.parse(await response.json()).token;
    }

    const ownerToken = await signIn("owner", OWNER_PASSWORD);
    return {
      store: profiles.store,
      ownerToken,
      request,
      signIn,
      async agents(token: string): Promise<AgentSummary[]> {
        return AgentListSchema.parse((await request("/auth/agents", token)).body).agents;
      },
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

  it("lists only each Profile's own Subagents, each looking different from its Main Agent", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const first = await startDaemon(dir);
    await first.request("/auth/profiles", first.ownerToken, {
      username: MEMBER,
      password: "a-temporary-member-password",
    });
    const temporary = await first.signIn(MEMBER, "a-temporary-member-password");
    const member = (await first.request("/auth/password", temporary, { password: MEMBER_PASSWORD }))
      .body as { token: string };
    // The member's Main Agent Thread opens its directory, where the Owner then places its Subagent.
    await (await first.open(member.token)).next(isSnapshot);
    await stopDaemon();
    const [memberId] = readdirSync(join(dir, "profiles"));
    writeAgent(
      join(dir, "profiles", memberId ?? "", "agents"),
      "garden.md",
      agentFile(
        { name: "Garden", description: "Knows the garden.", model: "faux-shopping/shopping" },
        "You know the garden.",
      ),
    );

    const daemon = await startDaemon(dir, {}, { firstStart: false });
    const memberToken = await daemon.signIn(MEMBER, MEMBER_PASSWORD);

    const ownerAgents = await daemon.agents(daemon.ownerToken);
    expect(ownerAgents.map((agent) => [agent.id, agent.kind, agent.appearance.name])).toEqual([
      ["main", "main", "Alfred"],
      ["shopping", "sub", "Shopping"],
    ]);
    const [ownerMain, ownerShopping] = ownerAgents;
    expect(ownerMain?.threadId).toBe(DEFAULT_MAIN_THREAD_ID);
    expect(ownerShopping?.description).toBe("Keeps the Profile's Shopping Lists.");
    expect(ownerShopping?.threadId).toBe(SHOPPING_THREAD);
    expect(ownerShopping?.appearance.avatarId).not.toBe(ownerMain?.appearance.avatarId);
    expect(ownerShopping?.appearance.ink).not.toBe(ownerMain?.appearance.ink);

    expect((await daemon.agents(memberToken)).map((agent) => agent.id)).toEqual(["main", "garden"]);

    // Another Profile's Subagent Thread does not exist for the member.
    const intruder = await daemon.open(memberToken, SHOPPING_THREAD);
    expect(await intruder.next((m) => m.type === "error")).toMatchObject({
      code: "unknown_thread",
      threadId: SHOPPING_THREAD,
    });
  });

  it("keeps a Subagent's direct Thread apart from the Main Agent Thread, across a restart", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const daemon = await startDaemon(dir, {
      main: [fauxAssistantMessage("The Main Agent answered.")],
      shopping: [fauxAssistantMessage("Shopping answered.")],
    });

    const direct = await daemon.open(daemon.ownerToken, SHOPPING_THREAD);
    expect(threadOf(await direct.next(isSnapshot))).toMatchObject({
      id: SHOPPING_THREAD,
      agentId: "shopping",
      kind: "direct",
      agentName: "Shopping",
      messages: [],
    });
    direct.send(
      createSubmitMessage({ threadId: SHOPPING_THREAD, requestId: "req-direct", text: "Hi" }),
    );
    await agentAnswered(direct);

    const mainThread = threadOf(await (await daemon.open(daemon.ownerToken)).next(isSnapshot));
    expect(mainThread).toMatchObject({ id: DEFAULT_MAIN_THREAD_ID, agentId: "main", kind: "main" });
    expect(mainThread.messages).toEqual([]);

    await stopDaemon();
    const again = await startDaemon(dir, {}, { firstStart: false });
    const reopened = threadOf(
      await (await again.open(again.ownerToken, SHOPPING_THREAD)).next(isSnapshot),
    );
    expect(reopened.messages.map((message) => [message.role, message.text])).toEqual([
      ["owner", "Hi"],
      ["agent", "Shopping answered."],
    ]);
  });

  it("answers with the Main Agent's model when a Subagent names none", async () => {
    const dir = newDir();
    writeAgent(
      join(dir, "agents"),
      "helper.md",
      agentFile({ name: "Helper", description: "Helps." }, "You help."),
    );
    const daemon = await startDaemon(dir, {
      main: [fauxAssistantMessage("Answered with the Main Agent's model.")],
    });

    const direct = await daemon.open(daemon.ownerToken, "direct:helper");
    await direct.next(isSnapshot);
    direct.send(createSubmitMessage({ threadId: "direct:helper", requestId: "req-1", text: "Hi" }));
    await agentAnswered(direct);
    const thread = threadOf(
      await (await daemon.open(daemon.ownerToken, "direct:helper")).next(isSnapshot),
    );
    expect(thread.messages.at(-1)).toMatchObject({
      role: "agent",
      text: "Answered with the Main Agent's model.",
    });
  });

  it("stops opening the daemon on an invalid Subagent file, naming the file", () => {
    const dir = newDir();
    writeAgent(
      join(dir, "agents"),
      "broken.md",
      agentFile({ name: "Broken" }, "Missing its description."),
    );
    expect(() => openProfileRuntimes(dir, () => Promise.reject(new Error("never opened")))).toThrow(
      join(dir, "agents", "broken.md"),
    );
  });

  it("asks for an Approval naming the Shopping Subagent before its batch is added", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const daemon = await startDaemon(dir, {
      shopping: [
        fauxAssistantMessage(
          fauxToolCall(
            "shopping_list_add_batch",
            { listId: "shared", items: ["Tea"] },
            { id: "batch-1" },
          ),
          { stopReason: "toolUse" },
        ),
        (context: AiContext) =>
          fauxAssistantMessage(`Result: ${toolResultText(context, "batch-1")}`),
      ],
    });
    daemon.store.setShoppingListEnabled(true);

    const direct = await daemon.open(daemon.ownerToken, SHOPPING_THREAD);
    await direct.next(isSnapshot);
    direct.send(
      createSubmitMessage({ threadId: SHOPPING_THREAD, requestId: "req-tea", text: "Add tea" }),
    );
    const approval = approvalOf(await direct.next(pendingApproval));
    expect(approval).toMatchObject({
      agentName: "Shopping",
      agentId: "shopping",
      threadId: SHOPPING_THREAD,
      tool: "shopping_list_add_batch",
      risk: "write",
    });
    expect(daemon.store.shoppingListItems("shared")).toEqual([]);
  });

  /** A daemon whose Owner has the Shopping Subagent and whose member has the Garden Subagent. */
  async function startWithMember(dir: string) {
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const first = await startDaemon(dir);
    await first.request("/auth/profiles", first.ownerToken, {
      username: MEMBER,
      password: "a-temporary-member-password",
    });
    const temporary = await first.signIn(MEMBER, "a-temporary-member-password");
    const member = (await first.request("/auth/password", temporary, { password: MEMBER_PASSWORD }))
      .body as { token: string };
    await (await first.open(member.token)).next(isSnapshot);
    await stopDaemon();
    const [memberId] = readdirSync(join(dir, "profiles"));
    writeAgent(
      join(dir, "profiles", memberId ?? "", "agents"),
      "garden.md",
      agentFile(
        { name: "Garden", description: "Knows the garden.", model: "faux-shopping/shopping" },
        "You know the garden.",
      ),
    );
    const daemon = await startDaemon(dir, {}, { firstStart: false });
    return { daemon, memberToken: await daemon.signIn(MEMBER, MEMBER_PASSWORD) };
  }

  it("keeps a Subagent's edited appearance across a restart, in its list entry and Thread", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    writeAgent(
      join(dir, "agents"),
      "pantry.md",
      agentFile(
        { name: "Pantry", description: "Knows the pantry.", model: "faux-shopping/shopping" },
        "You know the pantry.",
      ),
    );
    const daemon = await startDaemon(dir);
    const before = await daemon.agents(daemon.ownerToken);
    const pantryDefault = before.find((agent) => agent.id === "pantry")?.appearance;

    const groceries = { name: "Groceries", avatarId: "solo", ink: "rust" };
    const saved = await daemon.request("/auth/agents/shopping/appearance", daemon.ownerToken, {
      ...groceries,
      name: "  Groceries  ",
    });
    expect(saved).toEqual({ status: 200, body: groceries });
    await stopDaemon();

    const restarted = await startDaemon(dir, {}, { firstStart: false });
    const token = await restarted.signIn("owner", OWNER_PASSWORD);
    expect(await restarted.request("/auth/agents/shopping/appearance", token)).toEqual({
      status: 200,
      body: groceries,
    });
    const agents = await restarted.agents(token);
    expect(agents.map((agent) => [agent.id, agent.appearance])).toEqual([
      ["main", { name: "Alfred", avatarId: "solo", ink: "black" }],
      ["pantry", pantryDefault],
      ["shopping", groceries],
    ]);
    // A Subagent left alone keeps a default that differs from the Main Agent's.
    expect(pantryDefault?.avatarId).not.toBe("solo");
    expect(pantryDefault?.ink).not.toBe("black");

    const direct = await restarted.open(token, SHOPPING_THREAD);
    expect(threadOf(await direct.next(isSnapshot))).toMatchObject({
      id: SHOPPING_THREAD,
      agentName: "Groceries",
    });
  });

  it("refuses an Agent name another Agent of the Profile goes by, saved or by default", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const daemon = await startDaemon(dir);
    const save = (agentId: string, name: string) =>
      daemon.request(`/auth/agents/${agentId}/appearance`, daemon.ownerToken, {
        name,
        avatarId: "pair-left",
        ink: "blue",
      });

    expect(await save("shopping", " ALFRED ")).toEqual({
      status: 409,
      body: { error: "duplicate_agent_name" },
    });
    expect((await save("main", "shopping")).status).toBe(409);
    expect((await save("shopping", "Groceries")).status).toBe(200);
    expect((await save("main", "groceries")).status).toBe(409);
    // The Shopping name is free again once the Subagent goes by another.
    expect((await save("main", "Shopping")).status).toBe(200);
    expect((await save("shopping", "Shopping Helper")).status).toBe(200);
    expect((await save("nobody", "Nobody")).status).toBe(404);
    expect((await daemon.request("/auth/agents/nobody/appearance", daemon.ownerToken)).status).toBe(
      404,
    );
  });

  it("lets a Profile edit only its own Subagents, while the Owner manages any Profile's", async () => {
    const { daemon, memberToken } = await startWithMember(newDir());
    const look = { name: "Greenhouse", avatarId: "pair-right", ink: "green" };

    // The Owner's Shopping Subagent is not the member's to read or change.
    expect(
      (await daemon.request("/auth/agents/shopping/appearance", memberToken, look)).status,
    ).toBe(404);
    expect(
      (await daemon.request("/auth/profiles/owner/agents/shopping/appearance", memberToken, look))
        .status,
    ).toBe(401);
    expect(
      (await daemon.request("/auth/profiles/owner/agents/shopping/appearance", memberToken)).status,
    ).toBe(401);
    expect((await daemon.agents(daemon.ownerToken)).map((agent) => agent.appearance.name)).toEqual([
      "Alfred",
      "Shopping",
    ]);

    expect(await daemon.request("/auth/agents/garden/appearance", memberToken, look)).toEqual({
      status: 200,
      body: look,
    });
    const ownerLook = { ...look, name: "Orchard" };
    expect(
      await daemon.request(
        `/auth/profiles/${MEMBER}/agents/garden/appearance`,
        daemon.ownerToken,
        ownerLook,
      ),
    ).toEqual({ status: 200, body: ownerLook });
    expect(
      (
        await daemon.request(
          `/auth/profiles/${MEMBER}/agents/shopping/appearance`,
          daemon.ownerToken,
          ownerLook,
        )
      ).status,
    ).toBe(404);
    expect((await daemon.agents(memberToken)).map((agent) => agent.appearance.name)).toEqual([
      "Alfred",
      "Orchard",
    ]);
  });

  it("tracks only example Subagent definitions in the repository", () => {
    const agentsDir = fileURLToPath(new URL("../agents", import.meta.url));
    const tracked = execFileSync("git", ["ls-files", "--", "."], {
      cwd: agentsDir,
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.length > 0);
    expect(tracked).toContain("subagents/shopping.example.md");
    expect(tracked.filter((file) => !file.endsWith(".example.md"))).toEqual([]);
  });
});
