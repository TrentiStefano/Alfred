import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  AgentListSchema,
  AttachmentSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Attachment,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type AgentEnvironment,
  type DaemonServer,
  type EnvironmentHost,
} from "../index.ts";

const PASSWORD = "example-attachment-delegation-owner-password";
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string, threadId?: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: { match: (m: DaemonMessage) => boolean; resolve: (m: DaemonMessage) => void }[] =
    [];
  ws.on("message", (data: Buffer) => {
    const message = parseDaemonMessage(JSON.parse(data.toString("utf8")));
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(message);
    else inbox.push(message);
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
/** The text of the Agent's next message in the Thread, once it is finished. */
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

/** The model's view of the last Tool result in its context. */
function lastToolResult(context: AiContext): ToolResultMessage {
  const result = context.messages.findLast((message) => message.role === "toolResult");
  if (result?.role !== "toolResult") throw new Error("no Tool result in the context");
  return result;
}

const textOf = (result: ToolResultMessage) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

const call = (tool: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
  fauxAssistantMessage(fauxToolCall(tool, args, { id }), { stopReason: "toolUse" });

const dirs: string[] = [];
const clients: Client[] = [];
let server: DaemonServer | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agentFile = (name: string, model: string, body: string, connectors = false) =>
  `---\nname: ${name}\ndescription: ${name}.\nmodel: ${model}\n${connectors ? "connectors: [SearXNG]\n" : ""}---\n\n${body}\n`;

/** A fake Environment host that only remembers each Agent's Attachments folder. */
function fakeEnvironments() {
  const folders = new Map<string, string>();
  const host: EnvironmentHost = {
    open(spec): AgentEnvironment {
      if (spec.attachmentsDir !== undefined) folders.set(spec.agentId, spec.attachmentsDir);
      return {
        id: spec.id,
        name: `fake-${spec.agentId}`,
        connectors: spec.connectors,
        callTool: () => Promise.resolve({ isError: false, text: "" }),
        close: () => Promise.resolve(),
      };
    },
  };
  /** The files an Agent's Environment sees under /attachments, as `<id>/<name>`. */
  const filesOf = (agentId: string): string[] => {
    const folder = folders.get(agentId);
    if (folder === undefined) throw new Error(`${agentId} has no Environment`);
    return readdirSync(folder).flatMap((id) =>
      readdirSync(join(folder, id)).map((name) => `${id}/${name}`),
    );
  };
  const bytesOf = (agentId: string, path: string) =>
    readFileSync(join(folders.get(agentId) ?? "", path));
  return { host, filesOf, bytesOf };
}

async function startDaemon(script: {
  main?: FauxResponseStep[];
  diary?: FauxResponseStep[];
  mainSeesImages?: boolean;
  /** Give both Agents a Connector, and so an Environment, from this fake host. */
  environments?: EnvironmentHost;
}) {
  const dir = mkdtempSync(join(tmpdir(), "alfred-attachment-delegation-"));
  dirs.push(dir);
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(
    join(dir, "agents", "diary.md"),
    agentFile("Diary", "faux-diary/diary", "You keep a diary.", script.environments !== undefined),
  );
  writeFileSync(
    join(dir, "main.md"),
    agentFile(
      "Alfred",
      "faux-main/main",
      "You are the Main Agent.",
      script.environments !== undefined,
    ),
  );
  const main = fauxProvider({
    api: "faux-main",
    provider: "faux-main",
    models: [{ id: "main", input: script.mainSeesImages === false ? ["text"] : ["text", "image"] }],
    tokensPerSecond: 10_000,
  });
  main.setResponses(script.main ?? []);
  const diary = fauxProvider({
    api: "faux-diary",
    provider: "faux-diary",
    models: [{ id: "diary", input: ["text", "image"] }],
    tokensPerSecond: 10_000,
  });
  diary.setResponses(script.diary ?? []);
  const models = createModels();
  models.setProvider(main.provider);
  models.setProvider(diary.provider);
  const profiles = openProfileRuntimes(
    dir,
    (sqlitePath, profileId, store, agent, environment, attachments) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        retry: { enabled: false },
        approvals: { store: store.approvals, profileId },
        attachments: { store: attachments, profileId },
        ...(environment === undefined ? {} : { environment }),
      }),
    {
      mainAgentPath: () => join(dir, "main.md"),
      ...(script.environments === undefined
        ? {}
        : { enabledConnectors: ["SearXNG"], environments: script.environments }),
    },
  );
  await profiles.store.bootstrap("owner", PASSWORD);
  server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  const port = server.port;
  const signIn = await fetch(`${origin}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: PASSWORD }),
  });
  const token = ProfileSessionSchema.parse(await signIn.json()).token;
  const agents = AgentListSchema.parse(
    await (
      await fetch(`${origin}/auth/agents`, { headers: { authorization: `Bearer ${token}` } })
    ).json(),
  ).agents;
  const diaryThread = agents.find((agent) => agent.id === "diary")?.threadId ?? "";

  return {
    diaryThread,
    async upload(bytes: Buffer, name: string, threadId = "main"): Promise<Attachment> {
      const response = await fetch(
        `${origin}/auth/attachments?name=${encodeURIComponent(name)}&threadId=${encodeURIComponent(threadId)}`,
        { method: "POST", headers: { authorization: `Bearer ${token}` }, body: bytes },
      );
      expect(response.status).toBe(201);
      return AttachmentSchema.parse(await response.json());
    },
    async remove(id: string) {
      const response = await fetch(`${origin}/auth/attachments/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(204);
    },
    /** What a device opening `threadId` sees of it. */
    async threadOf(threadId: string): Promise<ThreadSnapshot> {
      const client = await connect(port, token, threadId);
      clients.push(client);
      const message = await client.next(isSnapshot);
      if (message.type !== "snapshot") throw new Error("expected a snapshot");
      return message.thread;
    },
    /** Open `threadId` without sending anything, which starts its Agent. */
    async open(threadId: string) {
      const client = await connect(port, token, threadId);
      clients.push(client);
      await client.next(isSnapshot);
    },
    /** Send a message in `threadId` and wait for its Agent to answer `reply`. */
    async send(
      text: string,
      requestId: string,
      reply: string,
      threadId = "main",
      attachments?: string[],
    ) {
      const client = await connect(port, token, threadId);
      clients.push(client);
      await client.next(isSnapshot);
      client.send(
        createSubmitMessage({
          threadId,
          requestId,
          text,
          ...(attachments === undefined ? {} : { attachments }),
        }),
      );
      while ((await agentReply(client)) !== reply) {
        // A step before the Agent's final words, such as a Tool call.
      }
    },
  };
}

const firstUserBlocks = (context: AiContext) => {
  const content = context.messages.find((message) => message.role === "user")?.content;
  return typeof content === "string" ? [{ type: "text" as const, text: content }] : (content ?? []);
};

it("delegates with Attachment ids: the Subagent's first message, Thread, Environment and list carry them", async () => {
  const environments = fakeEnvironments();
  let firstMessage: ReturnType<typeof firstUserBlocks> = [];
  let listed = "";
  let mainSaw = "";
  const delegated: string[] = [];
  const daemon = await startDaemon({
    environments: environments.host,
    main: [
      () =>
        call("delegate", { agent: "diary", question: "Keep these.", attachments: delegated }, "d1"),
      (context) => {
        mainSaw = textOf(lastToolResult(context));
        return fauxAssistantMessage("Done.");
      },
    ],
    diary: [
      (context) => {
        firstMessage = firstUserBlocks(context);
        return call("attachments_list", {}, "l1");
      },
      (context) => {
        listed = textOf(lastToolResult(context));
        return fauxAssistantMessage("Kept.");
      },
    ],
  });
  const photo = await daemon.upload(PHOTO, "beach.jpg");
  const note = await daemon.upload(Buffer.from("buy tea\n"), "notes.txt");
  delegated.push(photo.id, note.id);
  await daemon.open(daemon.diaryThread);
  expect(environments.filesOf("diary")).toEqual([]);

  await daemon.send("Ask the diary", "req-1", "Done.");

  expect(mainSaw).toBe("Kept.");
  expect(firstMessage.map((block) => block.type)).toEqual(["text", "image", "text"]);
  expect(firstMessage[0]).toMatchObject({ text: "Keep these." });
  expect(firstMessage[2]).toMatchObject({ text: `[Attachment ${note.id}: notes.txt]\nbuy tea\n` });
  expect(listed).toContain(`${photo.id}: beach.jpg`);
  expect(listed).toContain(`${note.id}: notes.txt`);
  expect(environments.filesOf("diary").sort()).toEqual(
    [`${note.id}/notes.txt`, `${photo.id}/beach.jpg`].sort(),
  );

  const shown = await daemon.threadOf("delegated:diary:main");
  expect(
    shown.messages.find((message) => message.role === "owner")?.attachments?.map((a) => a.id),
  ).toEqual([photo.id, note.id]);
});

it("refuses to delegate an Attachment the Main Agent can't read, and delegates nothing", async () => {
  let refused: ToolResultMessage | undefined;
  const daemon = await startDaemon({
    main: [
      call(
        "delegate",
        { agent: "diary", question: "Keep it.", attachments: ["att_missing"] },
        "d1",
      ),
      (context) => {
        refused = lastToolResult(context);
        return fauxAssistantMessage("Could not.");
      },
    ],
    diary: [fauxAssistantMessage("Should not be asked.")],
  });

  await daemon.send("Ask the diary", "req-1", "Could not.");

  expect(refused?.isError).toBe(true);
  expect(textOf(refused as ToolResultMessage)).toBe(
    "The attachment att_missing isn't available. Nothing was delegated.",
  );
  const shown = await daemon.threadOf("delegated:diary:main");
  expect(shown.messages).toEqual([]);
});

it("grants a Subagent the Attachments a Handoff suggestion names", async () => {
  let read = "";
  const handed: string[] = [];
  const daemon = await startDaemon({
    main: [
      () =>
        call("suggest_handoff", { agent: "diary", brief: "Keep this.", attachments: handed }, "h1"),
      fauxAssistantMessage("Suggested."),
    ],
    diary: [
      () => call("attachment_read", { id: handed[0] ?? "" }, "r1"),
      (context) => {
        read = textOf(lastToolResult(context));
        return fauxAssistantMessage("Read.");
      },
    ],
  });
  const note = await daemon.upload(Buffer.from("dear diary"), "today.md");
  handed.push(note.id);

  await daemon.send("Hand this off", "req-1", "Suggested.");
  await daemon.send("Read it", "req-2", "Read.", daemon.diaryThread);

  expect(read).toBe(`[Attachment ${note.id}: today.md]\ndear diary`);
});
