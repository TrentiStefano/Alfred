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
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type AgentActivity,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  toolActivityLabel,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-activity-owner-password";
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

/** Waits for the Thread's activity to become `expected`; `undefined` waits for it to clear. */
async function activity(
  client: Client,
  expected: AgentActivity | undefined,
): Promise<DaemonMessage> {
  return client.next(
    (m) =>
      m.type === "delta" &&
      m.event.kind === "activity" &&
      JSON.stringify(m.event.activity) === JSON.stringify(expected),
  );
}

async function snapshotActivity(client: Client): Promise<AgentActivity | undefined> {
  const message = await client.next((m) => m.type === "snapshot");
  if (message.type !== "snapshot") throw new Error("expected a snapshot");
  return message.thread.activity;
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function agentFile(fields: Record<string, string>, instructions: string): string {
  const frontmatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${instructions}\n`;
}

const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

describe("Agent activity status", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(script: {
    main?: FauxResponseStep[];
    shopping?: FauxResponseStep[];
    search?: (query: string) => Promise<string>;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-activity-"));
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
      (sqlitePath, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          ...(agent.definition.modules.includes("shopping-list")
            ? { shoppingLists: { store, profileId } }
            : {}),
          ...(agent.kind === "main" && script.search !== undefined
            ? { searxng: { enabled: true, search: script.search } }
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
      async open(threadId?: string) {
        const client = await connect(port, token, threadId);
        clients.push(client);
        return client;
      },
      async rename(agentId: string, name: string) {
        const response = await fetch(`${origin}/auth/agents/${agentId}/appearance`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ name, avatarId: "pair-left", ink: "green" }),
        });
        expect(response.ok).toBe(true);
      },
    };
  }

  it("shows what the Main Agent is doing while it works, and clears when the turn ends", async () => {
    const thinking = deferred<undefined>();
    const searched = deferred<string>();
    const daemon = await startDaemon({
      main: [
        async () => {
          await thinking.promise;
          return toolCall("searxng_web_search", { query: "weather" }, "s1");
        },
        fauxAssistantMessage("It will be sunny."),
      ],
      search: () => searched.promise,
    });
    const thread = await daemon.open();
    expect(await snapshotActivity(thread)).toBeUndefined();
    thread.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Weather?" }));

    try {
      await activity(thread, { agentId: "main", label: "Thinking…" });
      // A device that connects meanwhile sees it in its snapshot.
      expect(await snapshotActivity(await daemon.open())).toEqual({
        agentId: "main",
        label: "Thinking…",
      });

      thinking.resolve(undefined);
      await activity(thread, { agentId: "main", label: "Searching the web…" });

      searched.resolve("Sunny all day.");
      await activity(thread, undefined);
      await thread.next((m) => m.type === "delta" && m.event.kind === "turn_finish");
      expect(await snapshotActivity(await daemon.open())).toBeUndefined();
    } finally {
      thinking.resolve(undefined);
      searched.resolve("Sunny all day.");
    }
  });

  it("names the Subagent and its delegated Thread while the Main Agent asks it", async () => {
    const answering = deferred<undefined>();
    const daemon = await startDaemon({
      main: [
        toolCall("delegate", { agent: "shopping", question: "Is tea on the list?" }, "d1"),
        fauxAssistantMessage("Tea is there."),
      ],
      shopping: [
        async () => {
          await answering.promise;
          return fauxAssistantMessage("Yes, tea is on the list.");
        },
      ],
    });
    await daemon.rename("shopping", "Groceries");
    const thread = await daemon.open();
    await thread.next((m) => m.type === "snapshot");
    thread.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Tea?" }));

    try {
      await activity(thread, {
        agentId: "main",
        label: "Asking Groceries…",
        delegation: { agentId: "shopping", threadId: DELEGATED_THREAD },
      });
      // The Subagent's delegated Thread shows the Subagent at work.
      const delegated = await daemon.open(DELEGATED_THREAD);
      const snap = await snapshotActivity(delegated);
      if (snap === undefined) {
        await activity(delegated, { agentId: "shopping", label: "Thinking…" });
      } else {
        expect(snap).toEqual({ agentId: "shopping", label: "Thinking…" });
      }

      answering.resolve(undefined);
      await activity(delegated, undefined);
      await activity(thread, undefined);
    } finally {
      answering.resolve(undefined);
    }
  });

  it("clears the status line when the turn fails", async () => {
    const failing = deferred<undefined>();
    const daemon = await startDaemon({
      main: [
        async () => {
          await failing.promise;
          return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Model down." });
        },
      ],
    });
    const thread = await daemon.open();
    await thread.next((m) => m.type === "snapshot");
    thread.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "Hello" }));
    try {
      await activity(thread, { agentId: "main", label: "Thinking…" });
      failing.resolve(undefined);
      await activity(thread, undefined);
      await thread.next((m) => m.type === "delta" && m.event.kind === "turn_error");
    } finally {
      failing.resolve(undefined);
    }
  });

  it("gives each Tool a friendly action label, and an unknown Tool a generic one", () => {
    expect(toolActivityLabel("searxng_web_search")).toBe("Searching the web…");
    expect(toolActivityLabel("shopping_list_find")).toBe("Checking the Shopping Lists…");
    expect(toolActivityLabel("shopping_list_add_batch")).toBe("Updating a Shopping List…");
    expect(toolActivityLabel("alfred_save_note")).toBe("Saving a note…");
    expect(toolActivityLabel("alfred_delete_note")).toBe("Deleting a note…");
    expect(toolActivityLabel("some_new_tool")).toBe("Working…");
  });
});
