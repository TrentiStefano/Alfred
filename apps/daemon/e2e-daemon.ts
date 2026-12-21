import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context as AiContext,
} from "@earendil-works/pi-ai";
import { DEFAULT_MAIN_AGENT_NAME, DEFAULT_MAIN_THREAD_ID } from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  installSignalShutdown,
  openProfileRuntimes,
  openProfiles,
  startDaemonServer,
  type AgentRuntime,
  voiceProvidersFromEnv,
} from "./index.ts";
import { openAttachments } from "./lib/attachments.ts";

interface ControlledStream {
  stream: AssistantMessageEventStream;
  text: string;
}

type ControlCommand =
  | { cmd: "push_chunk"; text: string }
  | { cmd: "finish"; text?: string }
  | { cmd: "error"; message: string };

const PROVIDER_ID = "e2e-provider";
const MODEL_ID = "e2e-model";

function emitEvent(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function makeAssistantMessage(
  text: string,
  stopReason: AssistantMessage["stopReason"],
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content: text.length > 0 ? [{ type: "text", text }] : [],
    api: "faux",
    provider: PROVIDER_ID,
    model: MODEL_ID,
    usage: {
      input: 1,
      output: Math.max(1, text.length),
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1 + Math.max(1, text.length),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function extractLastOwnerText(context: AiContext): string {
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const msg = context.messages[i];
    if (msg?.role === "user") {
      if (typeof msg.content === "string") {
        return msg.content;
      }
      return msg.content
        .filter(
          (block): block is Extract<(typeof msg.content)[number], { type: "text" }> =>
            block.type === "text",
        )
        .map((block) => block.text)
        .join("");
    }
  }
  return "";
}

function parseControlCommand(line: string): ControlCommand | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (record.cmd === "push_chunk" && typeof record.text === "string") {
    return { cmd: "push_chunk", text: record.text };
  }
  if (record.cmd === "finish") {
    return typeof record.text === "string"
      ? { cmd: "finish", text: record.text }
      : { cmd: "finish" };
  }
  if (record.cmd === "error" && typeof record.message === "string") {
    return { cmd: "error", message: record.message };
  }
  return undefined;
}

/**
 * With a data directory, the fixture serves the Owner's Main Agent and a Notes Subagent the way the
 * daemon does, one Harness each; otherwise only a Main Agent on `ALFRED_E2E_SQLITE_PATH`.
 */
const dataDir = process.env.ALFRED_E2E_DATA_DIR;
const sqlitePath = process.env.ALFRED_E2E_SQLITE_PATH;
if (dataDir === undefined && (sqlitePath === undefined || sqlitePath.trim().length === 0)) {
  throw new Error("ALFRED_E2E_SQLITE_PATH or ALFRED_E2E_DATA_DIR is required.");
}

const host = process.env.ALFRED_DAEMON_HOST ?? "127.0.0.1";
const port = Number(process.env.ALFRED_DAEMON_PORT ?? "0");
const mode = process.env.ALFRED_E2E_MODE === "controlled" ? "controlled" : "auto";
const autoReply = process.env.ALFRED_E2E_AUTO_REPLY ?? "Auto reply from E2E daemon.";
const retryEnabled = process.env.ALFRED_E2E_RETRY_ENABLED !== "false";
const retryBaseDelayMs = Number(process.env.ALFRED_E2E_RETRY_BASE_MS ?? "50");
const partialIntervalMs = Number(process.env.ALFRED_E2E_PARTIAL_INTERVAL_MS ?? "0");
const persistWithinMs = Number(process.env.ALFRED_E2E_PERSIST_WITHIN_MS ?? "0");
/** The built web client, served from the daemon's own origin as on the Owner's host. */
const webRoot = process.env.ALFRED_E2E_WEB_ROOT;

let callCount = 0;
let activeStream: ControlledStream | undefined;

/** An auto-mode prompt containing this makes the model call the fake `write` Tool. */
const SAVE_NOTE_MARKER = "[save-note]";
/** An auto-mode prompt containing this makes the Main Agent ask the Notes Subagent to save a note. */
const DELEGATE_MARKER = "[delegate]";
/** In the Notes Subagent's instructions, so the model knows which Agent it answers for. */
const SUBAGENT_MARKER = "[e2e-notes-subagent]";
/** The Subagent never finishes answering after its Tool call, so the daemon can be killed then. */
const hangSubagent = process.env.ALFRED_E2E_HANG_SUBAGENT === "true";

function streamText(stream: AssistantMessageEventStream, text: string): void {
  stream.push({ type: "start", partial: makeAssistantMessage("", "pending") });
  stream.push({
    type: "text_start",
    contentIndex: 0,
    partial: makeAssistantMessage("", "pending"),
  });
  stream.push({
    type: "text_delta",
    contentIndex: 0,
    delta: text,
    partial: makeAssistantMessage(text, "pending"),
  });
  const finalMsg = makeAssistantMessage(text, "stop");
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial: finalMsg });
  stream.push({ type: "done", reason: "stop", message: finalMsg });
}

function streamToolCall(
  stream: AssistantMessageEventStream,
  id: string,
  name: string,
  args: Record<string, string>,
): void {
  const toolCall = { type: "toolCall" as const, id, name, arguments: args };
  const pending = makeAssistantMessage("", "pending");
  const done: AssistantMessage = { ...makeAssistantMessage("", "toolUse"), content: [toolCall] };
  stream.push({ type: "start", partial: pending });
  stream.push({ type: "toolcall_start", contentIndex: 0, partial: pending });
  stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: done });
  stream.push({ type: "done", reason: "toolUse", message: done });
}

function startStream(_model: unknown, context: AiContext): AssistantMessageEventStream {
  callCount += 1;
  const currentCall = callCount;
  const prompt = extractLastOwnerText(context);
  const stream = createAssistantMessageEventStream();

  if (mode === "auto") {
    emitEvent({ event: "stream_started", callCount: currentCall, prompt });
    const lastMessage = context.messages.at(-1);
    const subagent = JSON.stringify(context).includes(SUBAGENT_MARKER);
    if (lastMessage?.role !== "toolResult" && !subagent && prompt.includes(DELEGATE_MARKER)) {
      queueMicrotask(() => {
        streamToolCall(stream, `e2e-delegate-${String(currentCall)}`, "delegate", {
          agent: "notes",
          question: `Save a note ${SAVE_NOTE_MARKER}`,
        });
      });
      return stream;
    }
    if (lastMessage?.role !== "toolResult" && prompt.includes(SAVE_NOTE_MARKER)) {
      queueMicrotask(() => {
        streamToolCall(stream, `e2e-save-note-${String(currentCall)}`, "alfred_save_note", {
          text: "Buy stamps",
        });
      });
      return stream;
    }
    if (lastMessage?.role === "toolResult" && subagent && hangSubagent) {
      emitEvent({ event: "subagent_answering", callCount: currentCall });
      return stream;
    }
    if (lastMessage?.role === "toolResult") {
      const result = lastMessage.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
      queueMicrotask(() => {
        streamText(stream, `Tool result: ${result}`);
      });
      return stream;
    }
    queueMicrotask(() => {
      streamText(stream, autoReply.replaceAll("{prompt}", prompt));
    });
    return stream;
  }

  activeStream = { stream, text: "" };
  stream.push({ type: "start", partial: makeAssistantMessage("", "pending") });
  emitEvent({ event: "stream_started", callCount: currentCall, prompt });
  return stream;
}

if (mode === "controlled") {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const command = parseControlCommand(line);
    if (command === undefined || activeStream === undefined) {
      return;
    }
    if (command.cmd === "push_chunk") {
      const hadText = activeStream.text.length > 0;
      activeStream.text += command.text;
      if (!hadText) {
        activeStream.stream.push({
          type: "text_start",
          contentIndex: 0,
          partial: makeAssistantMessage("", "pending"),
        });
      }
      activeStream.stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta: command.text,
        partial: makeAssistantMessage(activeStream.text, "pending"),
      });
      return;
    }
    if (command.cmd === "finish") {
      const finalText = command.text ?? activeStream.text;
      if (activeStream.text.length === 0 && finalText.length > 0) {
        activeStream.stream.push({
          type: "text_start",
          contentIndex: 0,
          partial: makeAssistantMessage("", "pending"),
        });
        activeStream.stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: finalText,
          partial: makeAssistantMessage(finalText, "pending"),
        });
      }
      const finalMsg = makeAssistantMessage(finalText, "stop");
      activeStream.stream.push({
        type: "text_end",
        contentIndex: 0,
        content: finalText,
        partial: finalMsg,
      });
      activeStream.stream.push({ type: "done", reason: "stop", message: finalMsg });
      activeStream = undefined;
      return;
    }
    const errMsg = makeAssistantMessage("", "error", command.message);
    activeStream.stream.push({ type: "error", reason: "error", error: errMsg });
    activeStream = undefined;
  });
}

const provider = createProvider({
  id: PROVIDER_ID,
  auth: {
    apiKey: {
      name: "E2E API Key",
      resolve: () => Promise.resolve({ auth: { apiKey: "e2e-test-key" } }),
    },
  },
  models: [
    {
      id: MODEL_ID,
      name: "E2E Model",
      api: "faux",
      provider: PROVIDER_ID,
      baseUrl: "http://127.0.0.1:0",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_384,
      maxTokens: 1024,
    },
  ],
  api: {
    stream: startStream,
    streamSimple: startStream,
  },
});

const models = createModels();
models.setProvider(provider);

const retry = {
  enabled: retryEnabled,
  maxRetries: 3,
  baseDelayMs: retryBaseDelayMs,
  maxAgentDelayMs: retryBaseDelayMs,
};
const progress = { partialIntervalMs, persistWithinMs };

/** The Owner's Main Agent alone, from the example definition, on one SQLite file. */
async function serveMainAgent(sqlitePath: string) {
  const exampleAgentPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "agents",
    "main.example.md",
  );

  const store =
    process.env.ALFRED_E2E_SIGN_IN === "true" ? openProfiles(`${sqlitePath}.profiles`) : undefined;
  const attachments = openAttachments(dirname(sqlitePath));

  const innerRuntime = await createPiDurableAgentRuntime({
    sqlitePath,
    agentDefinitionPath: exampleAgentPath,
    ...(store === undefined
      ? {}
      : { approvals: { store: store.approvals, notes: store.demoNotes, profileId: "owner" } }),
    models,
    model: { provider: PROVIDER_ID, modelId: MODEL_ID },
    retry,
    progress,
  });

  const agentRuntime: AgentRuntime = {
    getSnapshot: (threadId) => innerRuntime.getSnapshot(threadId),
    subscribeThread: async (threadId, listener) => {
      const subscription = await innerRuntime.subscribeThread(threadId, listener);
      emitEvent({ event: "client_subscribed", threadId, seq: subscription.seq });
      return subscription;
    },
    submit: (input) => innerRuntime.submit(input),
    ...(innerRuntime.wakeApproval !== undefined
      ? {
          wakeApproval: (taskId, approvalId) =>
            innerRuntime.wakeApproval?.(taskId, approvalId) ?? Promise.resolve(),
        }
      : {}),
    ...(innerRuntime.close !== undefined
      ? { close: () => innerRuntime.close?.() ?? Promise.resolve() }
      : {}),
  };

  if (store !== undefined) await store.bootstrap("fixture-owner", "synthetic-password");
  const mainAgent = {
    id: "main",
    kind: "main" as const,
    name: DEFAULT_MAIN_AGENT_NAME,
    description: "The fixture's Main Agent.",
    threadId: DEFAULT_MAIN_THREAD_ID,
    tools: [],
  };
  return startDaemonServer({
    host,
    port,
    agentRuntime,
    ...(webRoot === undefined ? {} : { webRoot }),
    ...(store === undefined
      ? {}
      : {
          profiles: {
            store,
            attachments,
            runtimeFor: (profileId, agentId = "main") =>
              profileId === "owner" && agentId === "main"
                ? Promise.resolve(agentRuntime)
                : Promise.reject(
                    new Error("The streaming fixture supports the Owner's Main Agent only."),
                  ),
            agentsOf: () => [mainAgent],
            agentOfThread: (_profileId, threadId) =>
              threadId === DEFAULT_MAIN_THREAD_ID ? { agent: mainAgent } : undefined,
            close: () => {
              attachments.close();
              store.close();
              return Promise.resolve();
            },
          },
        }),
  });
}

/**
 * The Owner's Main Agent and its Notes Subagent, opened as the daemon opens them: from definition
 * files in the data directory, each in its own Harness, resuming interrupted work at once. The
 * command `{"cmd":"notes"}` reports the Owner's saved notes, so a test can count the writes.
 */
async function serveAgents(dir: string) {
  const model = `${PROVIDER_ID}/${MODEL_ID}`;
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(
    join(dir, "agents", "notes.md"),
    `---
name: Notes
description: Keeps the Profile's notes.
model: ${model}
modules: [demo-notes]
---

You keep the Profile's notes. ${SUBAGENT_MARKER}
`,
  );
  const mainAgentPath = join(dir, "e2e-main-agent.md");
  writeFileSync(
    mainAgentPath,
    `---
name: Alfred
description: The fixture's Main Agent.
model: ${model}
modules: []
connectors: []
---

You are the fixture's Main Agent.
`,
  );
  const profiles = openProfileRuntimes(
    dir,
    (agentSqlitePath, profileId, store, agent, _environment, attachments) =>
      createPiDurableAgentRuntime({
        sqlitePath: agentSqlitePath,
        attachments: { store: attachments, profileId },
        agent,
        models,
        retry,
        progress,
        approvals: {
          store: store.approvals,
          ...(agent.kind === "sub" ? { notes: store.demoNotes } : {}),
          profileId,
        },
      }),
    { mainAgentPath: () => mainAgentPath },
  );
  await profiles.store.bootstrap("fixture-owner", "synthetic-password");
  for (const agent of profiles.agentsOf("owner")) await profiles.runtimeFor("owner", agent.id);
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    if (line.trim() === JSON.stringify({ cmd: "notes" })) {
      emitEvent({ event: "notes", notes: profiles.store.demoNotes.list("owner") });
    }
  });
  // Loopback voice engines, set as the daemon reads them, for the voice benchmark (#232).
  const recognitionUrl = process.env.ALFRED_SPEECH_RECOGNITION_URL?.trim();
  const synthesisUrl = process.env.ALFRED_SPEECH_SYNTHESIS_URL?.trim();
  const voice = !recognitionUrl
    ? undefined
    : { recognitionUrl, ...(synthesisUrl ? { synthesisUrl } : {}) };
  const voiceProviders = voiceProvidersFromEnv(process.env, voice);
  return startDaemonServer({
    host,
    port,
    profiles,
    ...(voice === undefined ? {} : { voice }),
    ...(voiceProviders.configs.length === 0 ? {} : { voiceProviders }),
    ...(webRoot === undefined ? {} : { webRoot }),
  });
}

const server =
  dataDir === undefined ? await serveMainAgent(sqlitePath ?? "") : await serveAgents(dataDir);
emitEvent({ event: "listening", host, port: server.port });

installSignalShutdown({
  close: () => server.close(),
  onSignal: (signal) => {
    emitEvent({ event: "shutting_down", signal });
  },
});
