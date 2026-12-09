import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  createStubAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

let daemon: DaemonServer | undefined;
let recognizer: WebSocketServer | undefined;
let dataDir: string | undefined;
let microphone: WebSocket | undefined;
let thread: WebSocket | undefined;
let synthesizer: ReturnType<typeof createServer> | undefined;

afterEach(async () => {
  microphone?.terminate();
  thread?.terminate();
  await daemon?.close();
  if (recognizer !== undefined) {
    for (const client of recognizer.clients) client.terminate();
    recognizer.close();
  }
  if (synthesizer !== undefined) {
    await new Promise<void>((resolve) =>
      synthesizer?.close(() => {
        resolve();
      }),
    );
    synthesizer = undefined;
  }
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
});

function silentWav(): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt32LE(32_000, 28);
  header.write("data", 36);
  header.writeUInt32LE(32_000, 40);
  return Buffer.concat([header, Buffer.alloc(32_000)]);
}

function replyFrames(body: string): unknown[] {
  return body
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

function wireJson(data: RawData): unknown {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

async function signIn(port: number) {
  const login = await fetch(`http://127.0.0.1:${String(port)}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: "example-voice-owner-password" }),
  });
  return ProfileSessionSchema.parse(await login.json());
}

it("speaks the reply to a turn from the same Main Agent Thread", async () => {
  dataDir = mkdtempSync(join(tmpdir(), "alfred-voice-test-"));
  const reply = "Certo, ho aggiunto il pane alla lista della spesa.";
  const runtime = createStubAgentRuntime({ replyText: () => reply });
  const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(runtime));
  await profiles.store.bootstrap("owner", "example-voice-owner-password");
  const spoken: unknown[] = [];
  synthesizer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.once("end", () => {
      spoken.push(wireJson(chunks));
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(silentWav());
    });
  });
  synthesizer.listen(0, "127.0.0.1");
  await once(synthesizer, "listening");
  const address = synthesizer.address();
  if (address === null || typeof address === "string") throw new Error("Missing speech port");
  daemon = await startDaemonServer({
    profiles,
    voice: {
      recognitionUrl: "ws://127.0.0.1:8080/v1/audio/transcriptions/realtime",
      synthesisUrl: `http://127.0.0.1:${String(address.port)}/v1/audio/speech`,
    },
  });
  const { token } = await signIn(daemon.port);
  const url = `http://127.0.0.1:${String(daemon.port)}/voice/reply`;
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const body = JSON.stringify({
    requestId: "voice-test-turn",
    language: "auto",
    fallbackLanguage: "en",
  });
  await runtime.submit({
    threadId: DEFAULT_MAIN_THREAD_ID,
    requestId: "voice-test-turn",
    text: "Saluta",
  });
  const response = await fetch(url, { method: "POST", headers, body });
  expect(response.status).toBe(200);
  expect(replyFrames(await response.text())).toEqual([
    {
      type: "sentence",
      index: 0,
      text: reply,
      language: "it",
      durationMs: 1000,
      audio: silentWav().toString("base64"),
    },
    { type: "done", sentences: 1 },
  ]);
  expect(spoken).toEqual([{ input: reply, language: "it", response_format: "wav" }]);
});

it("streams a Profile's microphone to the local recognizer and returns editable final text", async () => {
  dataDir = mkdtempSync(join(tmpdir(), "alfred-voice-test-"));
  const profiles = openProfileRuntimes(dataDir, () => Promise.resolve(createStubAgentRuntime()));
  await profiles.store.bootstrap("owner", "example-voice-owner-password");
  const upstreamMessages: unknown[] = [];
  recognizer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(recognizer, "listening");
  const address = recognizer.address();
  if (address === null || typeof address === "string") throw new Error("Missing speech port");
  recognizer.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "session.created" }));
    socket.on("message", (data, binary) => {
      if (binary) {
        socket.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta",
            delta: "Buon",
          }),
        );
        socket.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.delta",
            delta: " giorno",
          }),
        );
        return;
      }
      const message = wireJson(data) as { type: string };
      upstreamMessages.push(message);
      if (message.type === "session.update") {
        socket.send(JSON.stringify({ type: "session.updated" }));
      }
      if (message.type === "input_audio_buffer.commit") {
        socket.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: "Buongiorno",
          }),
        );
        socket.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
      }
    });
  });
  const voice = {
    recognitionUrl: `ws://127.0.0.1:${String(address.port)}/v1/audio/transcriptions/realtime`,
  };
  try {
    daemon = await startDaemonServer({ profiles, voice });
  } catch (error) {
    await profiles.close();
    throw error;
  }
  const { token } = await signIn(daemon.port);
  microphone = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice`);
  const messages: unknown[] = [];
  microphone.on("message", (data) => messages.push(wireJson(data)));
  await once(microphone, "open");
  microphone.send(JSON.stringify({ type: "start", token, language: "it", mode: "dictation" }));
  await expect.poll(() => messages).toEqual([{ type: "ready" }]);
  microphone.send(Buffer.from([0, 0, 0, 0]));
  await expect.poll(() => messages).toContainEqual({ type: "partial", text: "Buon giorno" });
  microphone.send(JSON.stringify({ type: "stop" }));
  await expect.poll(() => messages).toContainEqual({ type: "final", text: "Buongiorno" });
  expect(upstreamMessages).toContainEqual({
    type: "session.update",
    session: { language: "it", sample_rate: 16_000 },
  });
});

it("runs Dictation, Voice mode and typed turns on the Agent's hosted model without a local model", async () => {
  dataDir = mkdtempSync(join(tmpdir(), "alfred-voice-test-"));
  const faux = fauxProvider({ tokensPerSecond: 10_000 });
  faux.setResponses([
    fauxAssistantMessage("Ho aggiunto il pane alla lista."),
    fauxAssistantMessage("Done, the milk is on the list too."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const profiles = openProfileRuntimes(dataDir, (sqlitePath) =>
    createPiDurableAgentRuntime({
      sqlitePath,
      models,
      model: { provider: faux.provider.id, modelId: faux.getModel().id },
      retry: { enabled: false },
    }),
  );
  await profiles.store.bootstrap("owner", "example-voice-owner-password");
  recognizer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(recognizer, "listening");
  const recognizerAddress = recognizer.address();
  if (recognizerAddress === null || typeof recognizerAddress === "string") {
    throw new Error("Missing recognizer port");
  }
  recognizer.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "session.created" }));
    socket.on("message", (data, binary) => {
      if (binary) {
        socket.send(
          JSON.stringify({
            type: "conversation.item.input_audio_transcription.completed",
            transcript: "Aggiungi il pane",
          }),
        );
      } else if ((wireJson(data) as { type: string }).type === "session.update") {
        socket.send(JSON.stringify({ type: "session.updated" }));
      }
    });
  });
  const spoken: unknown[] = [];
  synthesizer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.once("end", () => {
      spoken.push(wireJson(chunks));
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(silentWav());
    });
  });
  synthesizer.listen(0, "127.0.0.1");
  await once(synthesizer, "listening");
  const synthesizerAddress = synthesizer.address();
  if (synthesizerAddress === null || typeof synthesizerAddress === "string") {
    throw new Error("Missing synthesizer port");
  }
  daemon = await startDaemonServer({
    profiles,
    voice: {
      recognitionUrl: `ws://127.0.0.1:${String(recognizerAddress.port)}/v1/audio/transcriptions/realtime`,
      synthesisUrl: `http://127.0.0.1:${String(synthesizerAddress.port)}/v1/audio/speech`,
    },
  });
  const origin = `http://127.0.0.1:${String(daemon.port)}`;
  const { token } = await signIn(daemon.port);
  expect(await (await fetch(`${origin}/voice/status`)).json()).toMatchObject({
    dictation: true,
    conversation: true,
  });

  microphone = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice`);
  const heard: unknown[] = [];
  microphone.on("message", (data) => heard.push(wireJson(data)));
  await once(microphone, "open");
  microphone.send(JSON.stringify({ type: "start", token, language: "it", mode: "voice" }));
  await expect.poll(() => heard).toContainEqual({ type: "ready" });
  microphone.send(Buffer.from([0, 0, 0, 0]));
  await expect
    .poll(() => heard)
    .toContainEqual({ type: "final", text: "Aggiungi il pane", language: "it" });

  thread = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/ws`);
  const frames: DaemonMessage[] = [];
  thread.on("message", (data) => frames.push(parseDaemonMessage(wireJson(data))));
  await once(thread, "open");
  thread.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
  thread.send(
    JSON.stringify(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "voice-hosted-turn",
        text: "Aggiungi il pane",
      }),
    ),
  );
  const spokenReply = await fetch(`${origin}/voice/reply`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ requestId: "voice-hosted-turn", language: "auto" }),
  });
  expect(spokenReply.status).toBe(200);
  expect(replyFrames(await spokenReply.text())).toMatchObject([
    { type: "sentence", text: "Ho aggiunto il pane alla lista." },
    { type: "done" },
  ]);
  expect(spoken).toEqual([
    { input: "Ho aggiunto il pane alla lista.", language: "it", response_format: "wav" },
  ]);

  thread.send(
    JSON.stringify(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "typed-hosted-turn",
        text: "Add milk as well",
      }),
    ),
  );
  await expect
    .poll(() =>
      frames
        .map((frame) =>
          frame.type === "delta" && frame.event.kind === "text_delta" ? frame.event.delta : "",
        )
        .join(""),
    )
    .toContain("Done, the milk is on the list too.");
});
