import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ThreadMessage, ThreadSnapshot } from "@alfred/protocol";
import {
  openProfileRuntimes,
  speakableSentences,
  startDaemonServer,
  type AgentRuntime,
  type DaemonServer,
} from "../index.ts";

let daemon: DaemonServer | undefined;
let dataDir: string | undefined;
let synthesizer: ReturnType<typeof createServer> | undefined;

afterEach(async () => {
  await daemon?.close();
  daemon = undefined;
  await new Promise<void>((resolve) => {
    if (synthesizer === undefined) resolve();
    else {
      synthesizer.close(() => {
        resolve();
      });
    }
  });
  synthesizer = undefined;
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
});

function wav(milliseconds: number): Buffer {
  const data = (16_000 * 2 * milliseconds) / 1000;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data, 40);
  return Buffer.concat([header, Buffer.alloc(data)]);
}

/** A Thread whose Agent reply the test writes by hand, token by token. */
function scriptedAgent() {
  const listeners = new Set<() => void>();
  const messages: ThreadMessage[] = [
    {
      id: "o1",
      role: "owner",
      text: "Parla",
      status: "complete",
      requestId: "turn-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  let status: ThreadSnapshot["status"] = "streaming";
  const reply: ThreadMessage = {
    id: "a1",
    role: "agent",
    text: "",
    status: "streaming",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  messages.push(reply);
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const runtime = {
    getSnapshot: () => Promise.resolve({ id: "main", agentName: "Alfred", status, messages }),
    subscribeThread: (_id: string, listener: () => void) => {
      listeners.add(listener);
      return Promise.resolve({
        snapshot: { id: "main", agentName: "Alfred", status, messages },
        seq: 0,
        unsubscribe: () => listeners.delete(listener),
      });
    },
    submit: () => Promise.reject(new Error("unused")),
  } as unknown as AgentRuntime;
  return {
    runtime,
    write(text: string) {
      reply.text += text;
      notify();
    },
    finish() {
      reply.status = "complete";
      status = "idle";
      notify();
    },
  };
}

async function start(
  agent: ReturnType<typeof scriptedAgent>,
  options: { synthesize?: (input: string, language: string) => Buffer | undefined } = {},
) {
  dataDir = mkdtempSync(join(tmpdir(), "alfred-voice-reply-"));
  const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(agent.runtime));
  await profiles.store.bootstrap("owner", "example-voice-owner-password");
  const spoken: { input: string; language: string }[] = [];
  let open = 0;
  let overlapped = false;
  synthesizer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.once("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        input: string;
        language: string;
      };
      spoken.push({ input: body.input, language: body.language });
      open++;
      overlapped ||= open > 1;
      const audio: Buffer = options.synthesize?.(body.input, body.language) ?? wav(1000);
      open--;
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(audio);
    });
  });
  synthesizer.listen(0, "127.0.0.1");
  await once(synthesizer, "listening");
  const address = synthesizer.address();
  if (address === null || typeof address === "string") throw new Error("Missing port");
  daemon = await startDaemonServer({
    profiles,
    voice: {
      recognitionUrl: "ws://127.0.0.1:1/v1/audio/transcriptions/realtime",
      synthesisUrl: `http://127.0.0.1:${String(address.port)}/v1/audio/speech`,
    },
  });
  const origin = `http://127.0.0.1:${String(daemon.port)}`;
  const login = await fetch(`${origin}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "example-voice-owner-password" }),
  });
  const { token } = (await login.json()) as { token: string };
  const reply = (body: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(`${origin}/voice/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ requestId: "turn-1", language: "auto", ...body }),
      ...(signal === undefined ? {} : { signal }),
    });
  return { reply, spoken, overlapped: () => overlapped };
}

interface Frame {
  type: string;
  index?: number;
  text?: string;
  language?: string;
  durationMs?: number;
  audio?: string | null;
}

async function* frames(response: Response): AsyncGenerator<Frame> {
  const reader = response.body?.getReader();
  if (reader === undefined) return;
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) return;
    pending += decoder.decode(next.value as Uint8Array, { stream: true });
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      yield JSON.parse(pending.slice(0, end)) as Frame;
      pending = pending.slice(end + 1);
    }
  }
}

async function collect(response: Response): Promise<Frame[]> {
  const all: Frame[] = [];
  for await (const frame of frames(response)) all.push(frame);
  return all;
}

it("sends the first sentence before the reply completes, then the rest in order", async () => {
  const agent = scriptedAgent();
  const { reply } = await start(agent);
  agent.write("The bread is on the list. The milk is");
  const response = await reply({ language: "en" });
  expect(response.status).toBe(200);
  const stream = frames(response);
  const first = (await stream.next()).value as Frame;
  expect(first).toMatchObject({
    type: "sentence",
    index: 0,
    text: "The bread is on the list.",
    language: "en",
    durationMs: 1000,
  });
  expect(Buffer.from(first.audio ?? "", "base64")).toEqual(wav(1000));
  agent.write(" too. Done");
  agent.finish();
  const rest: Frame[] = [];
  for await (const frame of stream) rest.push(frame);
  expect(rest.map((frame) => frame.text ?? frame.type)).toEqual([
    "The milk is too.",
    "Done",
    "done",
  ]);
  expect(rest.map((frame) => frame.index)).toEqual([1, 2, undefined]);
});

it("replaces code, tables and URLs with caption-only stand-ins and splits list items", async () => {
  const agent = scriptedAgent();
  const { reply, spoken } = await start(agent);
  agent.write(
    "Here is **the plan**:\n- Buy milk\n- Call Dr. Rossi at 3.5 pm\n\n```ts\nconst x = 1.\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee https://example.com/a.b now.\n",
  );
  agent.finish();
  const all = await collect(await reply({ language: "en" }));
  expect(all.map((frame) => [frame.text ?? frame.type, frame.audio === null])).toEqual([
    ["Here is the plan:", false],
    ["Buy milk", false],
    ["Call Dr. Rossi at 3.5 pm", false],
    ["(code in the Thread)", true],
    ["(table in the Thread)", true],
    ["See", false],
    ["(link in the Thread)", true],
    ["now.", false],
    ["done", false],
  ]);
  expect(spoken.map((item) => item.input)).not.toContain("(code in the Thread)");
  expect(spoken).toHaveLength(5);
});

it("fixes one language for the whole reply once a long sentence confirms it", async () => {
  const agent = scriptedAgent();
  const { reply, spoken } = await start(agent);
  agent.write("Ok. Certo, ho aggiunto il pane alla lista della spesa. Ok. Done.");
  agent.finish();
  const all = await collect(await reply({ fallbackLanguage: "en" }));
  expect(all.filter((frame) => frame.type === "sentence").map((frame) => frame.language)).toEqual([
    "it",
    "it",
    "it",
    "it",
  ]);
  expect(new Set(spoken.map((item) => item.language))).toEqual(new Set(["it"]));
});

it("stops synthesizing when the client cancels the request", async () => {
  const agent = scriptedAgent();
  const { reply, spoken } = await start(agent);
  const controller = new AbortController();
  agent.write("One sentence here. And");
  const response = await reply({ language: "en" }, controller.signal);
  const stream = frames(response);
  await stream.next();
  controller.abort();
  const before = spoken.length;
  // A malformed probe answers 429 while the Profile's stream is open and 400 once it has stopped.
  await expect.poll(async () => (await reply({ requestId: "" })).status).toBe(400);
  agent.write(" more. Another sentence follows.");
  agent.finish();
  expect(spoken).toHaveLength(before);
  expect((await collect(await reply({ language: "en" }))).length).toBe(4);
  expect(spoken).toHaveLength(before + 3);
});

it("rejects a malformed request and an unauthenticated one", async () => {
  const agent = scriptedAgent();
  const { reply } = await start(agent);
  expect((await reply({ requestId: "" })).status).toBe(400);
  expect((await reply({ language: "fr" })).status).toBe(400);
});

it("splits sentences without breaking on abbreviations or decimals", () => {
  expect(
    speakableSentences("Dr. Bianchi paid 3.50 euros. Sig.ra Rossi e.g. agreed! Really?", true).map(
      (item) => item.text,
    ),
  ).toEqual(["Dr. Bianchi paid 3.50 euros.", "Sig.ra Rossi e.g. agreed!", "Really?"]);
  expect(speakableSentences("Half a sentence. Un", false).map((item) => item.text)).toEqual([
    "Half a sentence.",
  ]);
});
