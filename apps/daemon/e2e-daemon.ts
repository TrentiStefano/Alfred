import { dirname, resolve } from "node:path";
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
  openProfiles,
  startDaemonServer,
  type AgentRuntime,
} from "./index.ts";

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

const sqlitePath = process.env.ALFRED_E2E_SQLITE_PATH;
if (sqlitePath === undefined || sqlitePath.trim().length === 0) {
  throw new Error("ALFRED_E2E_SQLITE_PATH is required.");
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

function streamSaveNoteCall(stream: AssistantMessageEventStream, call: number): void {
  const toolCall = {
    type: "toolCall" as const,
    id: `e2e-save-note-${String(call)}`,
    name: "alfred_save_note",
    arguments: { text: "Buy stamps" },
  };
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
    if (lastMessage?.role !== "toolResult" && prompt.includes(SAVE_NOTE_MARKER)) {
      queueMicrotask(() => {
        streamSaveNoteCall(stream, currentCall);
      });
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
      input: ["text"],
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

const exampleAgentPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "agents",
  "main.example.md",
);

const store =
  process.env.ALFRED_E2E_SIGN_IN === "true" ? openProfiles(`${sqlitePath}.profiles`) : undefined;

const innerRuntime = await createPiDurableAgentRuntime({
  sqlitePath,
  agentDefinitionPath: exampleAgentPath,
  ...(store === undefined
    ? {}
    : { approvals: { store: store.approvals, notes: store.demoNotes, profileId: "owner" } }),
  models,
  model: { provider: PROVIDER_ID, modelId: MODEL_ID },
  retry: {
    enabled: retryEnabled,
    maxRetries: 3,
    baseDelayMs: retryBaseDelayMs,
    maxAgentDelayMs: retryBaseDelayMs,
  },
  progress: {
    partialIntervalMs,
    persistWithinMs,
  },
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
const server = await startDaemonServer({
  host,
  port,
  agentRuntime,
  ...(webRoot === undefined ? {} : { webRoot }),
  ...(store === undefined
    ? {}
    : {
        profiles: {
          store,
          runtimeFor: (profileId, agentId = "main") =>
            profileId === "owner" && agentId === "main"
              ? Promise.resolve(agentRuntime)
              : Promise.reject(
                  new Error("The streaming fixture supports the Owner's Main Agent only."),
                ),
          agentsOf: () => [
            {
              id: "main",
              kind: "main",
              name: DEFAULT_MAIN_AGENT_NAME,
              description: "The fixture's Main Agent.",
              threadId: DEFAULT_MAIN_THREAD_ID,
              tools: [],
            },
          ],
          close: () => {
            store.close();
            return Promise.resolve();
          },
        },
      }),
});
emitEvent({ event: "listening", host, port: server.port });

installSignalShutdown({
  close: () => server.close(),
  onSignal: (signal) => {
    emitEvent({ event: "shutting_down", signal });
  },
});
