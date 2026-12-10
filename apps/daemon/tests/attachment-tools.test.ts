import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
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
  AttachmentListSchema,
  AttachmentSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Attachment,
  type AttachmentRef,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type AgentEnvironment,
  type DaemonServer,
  type EnvironmentHost,
} from "../index.ts";

const PASSWORD = "example-attachment-tools-owner-password";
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
/** The text and Attachments of the Agent's next message in the Thread, once it is finished. */
async function agentReply(client: Client): Promise<{ text: string; attachments: AttachmentRef[] }> {
  const started = await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_start" && m.event.role === "agent",
  );
  const messageId =
    started.type === "delta" && started.event.kind === "turn_start" ? started.event.messageId : "";
  let text = "";
  let attachments: AttachmentRef[] =
    started.type === "delta" && started.event.kind === "turn_start"
      ? (started.event.attachments ?? [])
      : [];
  for (;;) {
    const message = await client.next(
      (m) =>
        m.type === "delta" &&
        "messageId" in m.event &&
        m.event.messageId === messageId &&
        (m.event.kind === "text_delta" ||
          m.event.kind === "turn_start" ||
          m.event.kind === "turn_finish"),
    );
    if (message.type !== "delta") continue;
    if (message.event.kind === "turn_start") {
      text = message.event.text ?? "";
      attachments = message.event.attachments ?? attachments;
    }
    if (message.event.kind === "text_delta") text += message.event.delta;
    if (message.event.kind === "turn_finish") return { text, attachments };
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
function fakeEnvironments(files: Record<string, Buffer> = {}) {
  const folders = new Map<string, string>();
  /** The part of an execution environment that Attachment creation reads files through. */
  const executionEnv = {
    id: "fake-env",
    cwd: "/work",
    readBinaryFile: (path: string) => {
      const bytes = files[path];
      return Promise.resolve(
        bytes === undefined
          ? { ok: false as const, error: new Error(`${path} not found`) }
          : { ok: true as const, value: new Uint8Array(bytes) },
      );
    },
  } as unknown as ExecutionEnv;
  const host: EnvironmentHost = {
    open(spec): AgentEnvironment {
      if (spec.attachmentsDir !== undefined) folders.set(spec.agentId, spec.attachmentsDir);
      return {
        id: spec.id,
        name: `fake-${spec.agentId}`,
        connectors: spec.connectors,
        callTool: () => Promise.resolve({ isError: false, text: "" }),
        executionEnv: () => Promise.resolve(executionEnv),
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
  const dir = mkdtempSync(join(tmpdir(), "alfred-attachment-tools-"));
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
      for (;;) {
        const answer = await agentReply(client);
        // Anything else is a step before the Agent's final words, such as a Tool call.
        if (answer.text === reply) return answer.attachments;
      }
    },
    /** What a second device sees of `threadId`: its Agent's messages, as a fresh snapshot shows them. */
    async agentMessages(threadId = "main") {
      const client = await connect(port, token, threadId);
      clients.push(client);
      const snapshot = await client.next(isSnapshot);
      return snapshot.type === "snapshot"
        ? snapshot.thread.messages.filter((message) => message.role === "agent")
        : [];
    },
    /** The Profile's Attachments, as `/auth/attachments` lists them. */
    async list(): Promise<Attachment[]> {
      const response = await fetch(`${origin}/auth/attachments`, {
        headers: { authorization: `Bearer ${token}` },
      });
      return AttachmentListSchema.parse(await response.json()).attachments;
    },
  };
}

it("lets the Main Agent list its Profile's Attachments by name and type, and read a file's text", async () => {
  const seen: Record<string, ToolResultMessage> = {};
  const daemon = await startDaemon({
    main: [
      call("attachments_list", { name: "NOTES" }, "l1"),
      (context) => {
        seen.byName = lastToolResult(context);
        return call("attachments_list", { mediaType: "image/" }, "l2");
      },
      (context) => {
        seen.byType = lastToolResult(context);
        return call("attachment_read", { id: notes.id }, "r1");
      },
      (context) => {
        seen.read = lastToolResult(context);
        return call("attachment_read", { id: photo.id }, "r2");
      },
      (context) => {
        seen.photo = lastToolResult(context);
        return fauxAssistantMessage("Done.");
      },
    ],
  });
  const notes = await daemon.upload(Buffer.from("buy tea\n"), "notes.txt");
  const photo = await daemon.upload(PHOTO, "beach.jpg");

  await daemon.send("What do I have?", "req-1", "Done.");

  expect(textOf(seen.byName as ToolResultMessage)).toContain(`${notes.id}: notes.txt`);
  expect(textOf(seen.byName as ToolResultMessage)).not.toContain(photo.id);
  expect(textOf(seen.byType as ToolResultMessage)).toContain(`${photo.id}: beach.jpg`);
  expect(textOf(seen.byType as ToolResultMessage)).not.toContain(notes.id);
  expect(textOf(seen.read as ToolResultMessage)).toBe(
    `[Attachment ${notes.id}: notes.txt]\nbuy tea\n`,
  );
});

it("refuses to read a photo when the Agent's model can't see images", async () => {
  let read: ToolResultMessage | undefined;
  const blind = await startDaemon({
    mainSeesImages: false,
    main: [
      () => call("attachment_read", { id: photoId }, "r1"),
      (context) => {
        read = lastToolResult(context);
        return fauxAssistantMessage("I can't see it.");
      },
    ],
  });
  const photoId = (await blind.upload(PHOTO, "beach.jpg")).id;

  await blind.send("Look at my photo", "req-1", "I can't see it.");

  expect(read?.isError).toBe(true);
  expect(textOf(read as ToolResultMessage)).toBe("This Agent's model can't see images");
});

it("shows a Subagent only the Attachments sent in its own Threads", async () => {
  const seen: Record<string, ToolResultMessage> = {};
  const daemon = await startDaemon({
    main: [fauxAssistantMessage("Nice.")],
    diary: [
      call("attachments_list", {}, "l1"),
      (context) => {
        seen.before = lastToolResult(context);
        return call("attachment_read", { id: mainPhoto.id }, "r1");
      },
      (context) => {
        seen.other = lastToolResult(context);
        return fauxAssistantMessage("Nothing yet.");
      },
      call("attachments_list", {}, "l2"),
      (context) => {
        seen.after = lastToolResult(context);
        return call("attachment_read", { id: diaryNote.id }, "r2");
      },
      (context) => {
        seen.own = lastToolResult(context);
        return fauxAssistantMessage("Got it.");
      },
    ],
  });
  const mainPhoto = await daemon.upload(PHOTO, "beach.jpg");
  await daemon.send("A photo", "req-1", "Nice.", "main", [mainPhoto.id]);

  await daemon.send("What can you see?", "req-2", "Nothing yet.", daemon.diaryThread);
  expect(textOf(seen.before as ToolResultMessage)).toBe("No attachments match.");
  expect(seen.other?.isError).toBe(true);
  expect(textOf(seen.other as ToolResultMessage)).toBe("That attachment isn't available to you.");

  const diaryNote = await daemon.upload(Buffer.from("dear diary"), "today.md", daemon.diaryThread);
  await daemon.send("Keep this", "req-3", "Got it.", daemon.diaryThread, [diaryNote.id]);
  expect(textOf(seen.after as ToolResultMessage)).toContain(`${diaryNote.id}: today.md`);
  expect(textOf(seen.after as ToolResultMessage)).not.toContain(mainPhoto.id);
  expect(textOf(seen.own as ToolResultMessage)).toBe(
    `[Attachment ${diaryNote.id}: today.md]\ndear diary`,
  );
});

it("puts the Attachments an Agent may read in its Environment, read-only, and takes removed ones out", async () => {
  const environments = fakeEnvironments();
  let listed = "";
  const daemon = await startDaemon({
    environments: environments.host,
    main: [
      fauxAssistantMessage("Nice."),
      call("attachments_list", {}, "l1"),
      (context) => {
        listed = textOf(lastToolResult(context));
        return fauxAssistantMessage("Listed.");
      },
    ],
    diary: [fauxAssistantMessage("Kept.")],
  });
  const photo = await daemon.upload(PHOTO, "beach.jpg");
  await daemon.send("A photo", "req-1", "Nice.", "main", [photo.id]);
  await daemon.open(daemon.diaryThread);

  expect(environments.filesOf("main")).toEqual([`${photo.id}/beach.jpg`]);
  expect(environments.bytesOf("main", `${photo.id}/beach.jpg`)).toEqual(PHOTO);
  expect(environments.filesOf("diary")).toEqual([]);

  await daemon.send("Keep it", "req-2", "Kept.", daemon.diaryThread, [photo.id]);
  expect(environments.filesOf("diary")).toEqual([`${photo.id}/beach.jpg`]);

  await daemon.send("What do I have?", "req-3", "Listed.");
  expect(listed).toContain(`in your Environment at /attachments/${photo.id}/beach.jpg`);

  await daemon.remove(photo.id);
  expect(environments.filesOf("main")).toEqual([]);
  expect(environments.filesOf("diary")).toEqual([]);
});

it("lets an Agent create an Attachment from text, and shows it in its reply on every device", async () => {
  let result = "";
  const daemon = await startDaemon({
    main: [
      call("attachment_create", { name: "plan.md", text: "# Plan\nbuy tea\n" }, "c1"),
      (context) => {
        result = textOf(lastToolResult(context));
        return fauxAssistantMessage("Here is the plan.");
      },
    ],
  });

  const live = await daemon.send("Write me a plan", "req-1", "Here is the plan.");

  const stored = await daemon.list();
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    name: "plan.md",
    kind: "file",
    source: "agent",
    agentId: "main",
    threadId: "main",
  });
  expect(result).toContain(stored[0]?.id);
  expect(live.map((ref) => ref.name)).toEqual(["plan.md"]);
  const replies = await daemon.agentMessages();
  const reply = replies.find((message) => message.text === "Here is the plan.");
  expect(reply?.attachments?.map((ref) => ref.id)).toEqual([stored[0]?.id]);
});

it("lets an Agent create an Attachment from a file in its Environment", async () => {
  const environments = fakeEnvironments({ "/work/report.csv": Buffer.from("a,b\n1,2\n") });
  const daemon = await startDaemon({
    environments: environments.host,
    main: [
      call("attachment_create", { path: "/work/report.csv" }, "c1"),
      fauxAssistantMessage("Report attached."),
    ],
  });

  await daemon.send("Send the report", "req-1", "Report attached.");

  const stored = await daemon.list();
  expect(stored.map((a) => [a.name, a.mediaType, a.source])).toEqual([
    ["report.csv", "text/csv", "agent"],
  ]);
  const reply = (await daemon.agentMessages()).find((m) => m.text === "Report attached.");
  expect(reply?.attachments?.map((ref) => ref.name)).toEqual(["report.csv"]);
});

it("keeps an Environment file of any type as an Attachment, though Alfred can't read it", async () => {
  let read: ToolResultMessage | undefined;
  const environments = fakeEnvironments({ "/work/site.zip": Buffer.from([0x50, 0x4b, 3, 4]) });
  const daemon = await startDaemon({
    environments: environments.host,
    main: [
      call("attachment_create", { path: "/work/site.zip" }, "c1"),
      async () => {
        const [zip] = await daemon.list();
        return call("attachment_read", { id: zip?.id ?? "" }, "r1");
      },
      (context) => {
        read = lastToolResult(context);
        return fauxAssistantMessage("Zipped.");
      },
    ],
  });

  await daemon.send("Zip the site", "req-1", "Zipped.");

  const stored = await daemon.list();
  expect(stored.map((a) => [a.name, a.kind, a.mediaType])).toEqual([
    ["site.zip", "file", "application/octet-stream"],
  ]);
  expect(textOf(read as ToolResultMessage)).toBe(
    `[Attachment ${stored[0]?.id ?? ""}: site.zip]\n[Alfred can't read this kind of file; it is kept as it is.]`,
  );
});

it("refuses to create an Attachment from a bad name, or from a path without an Environment", async () => {
  const seen: ToolResultMessage[] = [];
  const daemon = await startDaemon({
    main: [
      call("attachment_create", { name: "run.exe", text: "hi" }, "c1"),
      (context) => {
        seen.push(lastToolResult(context));
        return call("attachment_create", { path: "/work/a.txt" }, "c2");
      },
      (context) => {
        seen.push(lastToolResult(context));
        return fauxAssistantMessage("Could not.");
      },
    ],
  });

  await daemon.send("Make files", "req-1", "Could not.");

  expect(seen.map((result) => result.isError)).toEqual([true, true]);
  expect(textOf(seen[0] as ToolResultMessage)).toContain(".txt");
  expect(textOf(seen[1] as ToolResultMessage)).toContain("Environment");
  expect(await daemon.list()).toEqual([]);
});

it("refuses to create an Attachment from an Environment file over 10 MB, with the store's words", async () => {
  let refused: ToolResultMessage | undefined;
  const environments = fakeEnvironments({
    "/work/big.txt": Buffer.alloc(10 * 1024 * 1024 + 1, "x"),
  });
  const daemon = await startDaemon({
    environments: environments.host,
    main: [
      call("attachment_create", { path: "/work/big.txt" }, "c1"),
      (context) => {
        refused = lastToolResult(context);
        return fauxAssistantMessage("Too big.");
      },
    ],
  });

  await daemon.send("Send the big file", "req-1", "Too big.");

  expect(refused?.isError).toBe(true);
  expect(textOf(refused as ToolResultMessage)).toBe("Attachments can be at most 10 MB.");
  expect(await daemon.list()).toEqual([]);
});

it("lets the Main Agent list an Attachment a Subagent created", async () => {
  let listed = "";
  const daemon = await startDaemon({
    main: [
      call("attachments_list", {}, "l1"),
      (context) => {
        listed = textOf(lastToolResult(context));
        return fauxAssistantMessage("Listed.");
      },
    ],
    diary: [
      call("attachment_create", { name: "entry.txt", text: "dear diary" }, "c1"),
      fauxAssistantMessage("Written."),
    ],
  });

  await daemon.send("Write an entry", "req-1", "Written.", daemon.diaryThread);
  await daemon.send("What is there?", "req-2", "Listed.");

  const stored = await daemon.list();
  expect(stored[0]).toMatchObject({
    source: "agent",
    agentId: "diary",
    threadId: daemon.diaryThread,
  });
  expect(listed).toContain(`${stored[0]?.id ?? ""}: entry.txt`);
});
