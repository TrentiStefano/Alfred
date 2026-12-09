import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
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
  sentenceEnds,
  speakableSentences,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const PASSWORD = "example-interrupt-owner-password";
const REPLY = "The bread is on the list. The milk is on the list too. Anything else?";

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string): Promise<Client> {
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
  ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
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

function threadOf(message: DaemonMessage): ThreadSnapshot {
  if (message.type !== "snapshot") throw new Error(`expected a snapshot, got ${message.type}`);
  return message.thread;
}

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";

const dirs: string[] = [];
const clients: Client[] = [];
let server: DaemonServer | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startDaemon() {
  const dir = mkdtempSync(join(tmpdir(), "alfred-interrupt-"));
  dirs.push(dir);
  const main = fauxProvider({
    api: "faux-main",
    provider: "faux-main",
    models: [{ id: "main" }],
    tokensPerSecond: 10_000,
  });
  const seen: string[] = [];
  main.setResponses([
    fauxAssistantMessage(REPLY),
    (context: AiContext) => {
      seen.push(JSON.stringify(context.messages.filter((m) => m.role === "user")));
      return fauxAssistantMessage("Noted.");
    },
  ]);
  const models = createModels();
  models.setProvider(main.provider);
  const mainAgentPath = join(dir, "test-main-agent.md");
  writeFileSync(
    mainAgentPath,
    "---\nname: Alfred\ndescription: The Main Agent.\nmodel: faux-main/main\n---\n\nYou are the Main Agent.\n",
  );
  const profiles = openProfileRuntimes(
    dir,
    (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        retry: { enabled: false },
        approvals: { store: store.approvals, profileId },
      }),
    { mainAgentPath: () => mainAgentPath },
  );
  await profiles.store.bootstrap("owner", PASSWORD);
  server = await startDaemonServer({
    host: "127.0.0.1",
    port: 0,
    profiles,
    voice: {
      recognitionUrl: "ws://127.0.0.1:1/v1/audio/transcriptions/realtime",
      synthesisUrl: "http://127.0.0.1:1/v1/audio/speech",
    },
  });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  const port = server.port;
  const login = await fetch(`${origin}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: PASSWORD }),
  });
  const token = ProfileSessionSchema.parse(await login.json()).token;
  const interrupt = (body: unknown, auth: string | null = token) =>
    fetch(`${origin}/voice/interrupt`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(auth === null ? {} : { authorization: `Bearer ${auth}` }),
      },
      body: JSON.stringify(body),
    });
  const open = async () => {
    const client = await connect(port, token);
    clients.push(client);
    return client;
  };
  return { interrupt, open, seen };
}

/** A finished turn "req-1": the Owner's question and the Agent's three-sentence reply. */
async function askAndHear(daemon: Awaited<ReturnType<typeof startDaemon>>) {
  const device = await daemon.open();
  await device.next(isSnapshot);
  device.send(createSubmitMessage({ threadId: "main", requestId: "req-1", text: "The list?" }));
  await device.next((m) => m.type === "delta" && m.event.kind === "turn_finish" && m.seq > 2);
  return device;
}

it("keeps the full reply and an Interrupted marker after the last sentence heard, on every device", async () => {
  const daemon = await startDaemon();
  const first = await askAndHear(daemon);
  const other = await daemon.open();
  await other.next(isSnapshot);

  const response = await daemon.interrupt({ requestId: "req-1", afterSentence: 0 });
  expect(response.status).toBe(204);

  const live = await other.next((m) => m.type === "delta" && m.event.kind === "interrupted");
  expect(live).toMatchObject({
    event: {
      kind: "interrupted",
      interruption: { requestId: "req-1", afterSentence: 0, offset: 25 },
    },
  });
  await first.next((m) => m.type === "delta" && m.event.kind === "interrupted");

  const reloaded = threadOf(await (await daemon.open()).next(isSnapshot));
  expect(reloaded.interruptions).toEqual([{ requestId: "req-1", afterSentence: 0, offset: 25 }]);
  const reply = reloaded.messages.find((m) => m.role === "agent");
  expect(reply?.text).toBe(REPLY);
  expect(REPLY.slice(0, 25)).toBe("The bread is on the list.");
});

it("tells the Agent where the Profile stopped listening with the next turn only", async () => {
  const daemon = await startDaemon();
  const device = await askAndHear(daemon);
  await daemon.interrupt({ requestId: "req-1", afterSentence: 1 });
  await device.next((m) => m.type === "delta" && m.event.kind === "interrupted");

  device.send(createSubmitMessage({ threadId: "main", requestId: "req-2", text: "Add eggs" }));
  await device.next(
    (m) => m.type === "delta" && m.event.kind === "text_delta" && m.event.delta.includes("Noted"),
  );
  expect(daemon.seen[0]).toContain("stopped listening after the sentence");
  expect(daemon.seen[0]).toContain("The milk is on the list too.");
  expect(daemon.seen[0]).toContain("Add eggs");

  const thread = threadOf(await (await daemon.open()).next(isSnapshot));
  const owner = thread.messages.filter((m) => m.role === "owner").map((m) => m.text);
  expect(owner).toEqual(["The list?", "Add eggs"]);
});

it("marks the start of the reply when no sentence finished, and records a reply once", async () => {
  const daemon = await startDaemon();
  const device = await askAndHear(daemon);
  expect((await daemon.interrupt({ requestId: "req-1", afterSentence: -1 })).status).toBe(204);
  expect((await daemon.interrupt({ requestId: "req-1", afterSentence: 2 })).status).toBe(204);
  await device.next((m) => m.type === "delta" && m.event.kind === "interrupted");
  const thread = threadOf(await (await daemon.open()).next(isSnapshot));
  expect(thread.interruptions).toEqual([{ requestId: "req-1", afterSentence: -1, offset: 0 }]);
});

it("refuses unauthenticated, malformed, unknown and out-of-range interruptions", async () => {
  const daemon = await startDaemon();
  await askAndHear(daemon);
  expect((await daemon.interrupt({ requestId: "req-1", afterSentence: 0 }, null)).status).toBe(401);
  expect((await daemon.interrupt({ requestId: "", afterSentence: 0 })).status).toBe(400);
  expect((await daemon.interrupt({ requestId: "nope", afterSentence: 0 })).status).toBe(404);
  expect((await daemon.interrupt({ requestId: "req-1", afterSentence: 9 })).status).toBe(400);
});

it("finds where each sentence ends in the Markdown it came from", () => {
  const markdown =
    "Hello **there**, friend. See [the docs](https://example.com/a) now.\n\n- One item.";
  const sentences = speakableSentences(markdown, true);
  const ends = sentenceEnds(markdown, sentences);
  expect(sentences.map((s) => s.text)).toEqual([
    "Hello there, friend.",
    "See the docs now.",
    "One item.",
  ]);
  expect(ends.map((end, i) => markdown.slice(i === 0 ? 0 : (ends[i - 1] ?? 0), end))).toEqual([
    "Hello **there**, friend.",
    " See [the docs](https://example.com/a) now.",
    "\n\n- One item.",
  ]);
});
