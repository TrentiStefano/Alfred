import { mkdtempSync, rmSync } from "node:fs";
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
} from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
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

const OWNER_PASSWORD = "example-recovery-owner-password";
const TOOL = "ledger_add_entry";
const ENTRY = { entry: "Example entry" };

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string): Promise<Client> {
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

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";
const approvalWithStatus =
  (status: Approval["status"]) =>
  (m: DaemonMessage): boolean =>
    m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === status;
const agentFinished = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId !== "";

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

/**
 * A controlled Connector whose one `write` Tool records each change it makes. While `hang` is
 * set, a call makes its change and then never answers, as a server that dropped its reply would.
 */
function createLedger() {
  const changes: string[] = [];
  const control = { hang: false };
  let changed: () => void = () => undefined;
  const extension = defineExtension({
    name: "connector-ledger",
    tools: [
      {
        name: TOOL,
        description: "Ledger: add an entry.",
        parameters: obj({ entry: str({ minLength: 1 }) }),
        replay: "unsafe" as const,
        execute: async ({ entry }: { entry: string }, _api: unknown, context: Context) => {
          changes.push(entry);
          changed();
          if (control.hang) {
            await new Promise<void>((_resolve, reject) => {
              context.abortSignal?.addEventListener("abort", () => {
                reject(new Error("closed"));
              });
            });
          }
          return { output: [{ type: "text" as const, text: `Added: ${entry}` }] };
        },
      },
    ],
  });
  return {
    changes,
    control,
    extension,
    /** Resolves once the Connector made its next change. */
    nextChange: () =>
      new Promise<void>((resolve) => {
        changed = resolve;
      }),
  };
}

describe("Recovering a gated call a restart cut off", () => {
  const dirs: string[] = [];
  let server: DaemonServer | undefined;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(
    dir: string,
    ledger: ReturnType<typeof createLedger>,
    responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
    bootstrap: boolean,
  ) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, profileId },
        agent: { ...agent, connectorTools: [ledger.extension] },
      }),
    );
    profiles.store.approvals.catalog.setConnectorTools("Ledger", [
      {
        name: TOOL,
        label: "Add entry",
        activityLabel: "Ledger: Add entry…",
        risk: "write",
        fixedRisk: true,
        source: { kind: "connector", name: "Ledger" },
      },
    ]);
    if (bootstrap) {
      await profiles.store.bootstrap("owner", OWNER_PASSWORD);
      const owner = { id: "owner", owner: true };
      profiles.store.approvals.change(owner, {
        kind: "standing_allowed",
        tool: TOOL,
        allowed: true,
      });
      profiles.store.approvals.change(owner, {
        kind: "standing_approval",
        tool: TOOL,
        granted: true,
      });
    }
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const signIn = await fetch(`http://127.0.0.1:${String(server.port)}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const { token } = ProfileSessionSchema.parse(await signIn.json());
    const port = server.port;
    const device = async () => {
      const client = await connect(port, token);
      clients.push(client);
      return client;
    };
    return { store: profiles.store, device };
  }

  async function stop(): Promise<void> {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
  }

  /** Runs the call under its Standing Approval, and restarts the daemon after its change. */
  async function cutOffAfterChange(ledger: ReturnType<typeof createLedger>) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-recovery-"));
    dirs.push(dir);
    const first = await start(
      dir,
      ledger,
      [
        fauxAssistantMessage(fauxToolCall(TOOL, ENTRY, { id: "first" }), {
          stopReason: "toolUse",
        }),
      ],
      true,
    );
    const phone = await first.device();
    await phone.next(isSnapshot);
    ledger.control.hang = true;
    const changed = ledger.nextChange();
    phone.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-add-entry",
        text: "Add the entry",
      }),
    );
    await changed;
    await stop();
    ledger.control.hang = false;
    return dir;
  }

  it("asks again before repeating a call a restart cut off, even under a Standing Approval", async () => {
    const ledger = createLedger();
    const dir = await cutOffAfterChange(ledger);
    expect(ledger.changes).toEqual([ENTRY.entry]);

    let told = "";
    const second = await start(
      dir,
      ledger,
      [
        (context: AiContext) => {
          told = toolResultText(context, "first");
          return fauxAssistantMessage(fauxToolCall(TOOL, ENTRY, { id: "retry" }), {
            stopReason: "toolUse",
          });
        },
        (context: AiContext) => fauxAssistantMessage(`Result: ${toolResultText(context, "retry")}`),
      ],
      false,
    );
    const phone = await second.device();
    const snapshot = threadOf(await phone.next(isSnapshot));
    const asked = approvalOf(await phone.next(approvalWithStatus("pending")));

    expect(told).toContain("interrupted");
    expect(asked).toMatchObject({ tool: TOOL, arguments: ENTRY });
    // The retry waits for the Profile: the remembered rule doesn't run it a second time.
    expect(ledger.changes).toEqual([ENTRY.entry]);
    const laptop = await second.device();
    const reconnected = threadOf(await laptop.next(isSnapshot));
    expect(reconnected.uncertainCalls).toEqual([
      { tool: TOOL, toolLabel: "Ledger · Add entry", since: expect.any(String) as string },
    ]);
    expect(snapshot.approvals?.length ?? 0).toBeLessThanOrEqual(1);

    // Both devices answer at once; the call runs exactly once more.
    const answer = (client: Client, requestId: string) => {
      client.send({
        type: "approval_decision",
        requestId,
        approvalId: asked.id,
        decision: "approve",
        digest: asked.digest,
      });
    };
    answer(phone, "req-phone-approve");
    answer(laptop, "req-laptop-approve");
    await phone.next(approvalWithStatus("approved"));
    await phone.next(agentFinished);
    expect(ledger.changes).toEqual([ENTRY.entry, ENTRY.entry]);

    const later = await second.device();
    expect(threadOf(await later.next(isSnapshot)).uncertainCalls).toBeUndefined();
  });

  it("runs nothing when the Profile rejects the repeat, which settles the Uncertain call", async () => {
    const ledger = createLedger();
    const dir = await cutOffAfterChange(ledger);

    const second = await start(
      dir,
      ledger,
      [
        fauxAssistantMessage(fauxToolCall(TOOL, ENTRY, { id: "retry" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("I left the entry as it is."),
      ],
      false,
    );
    const phone = await second.device();
    await phone.next(isSnapshot);
    const asked = approvalOf(await phone.next(approvalWithStatus("pending")));
    phone.send({
      type: "approval_decision",
      requestId: "req-reject",
      approvalId: asked.id,
      decision: "reject",
      digest: asked.digest,
    });
    await phone.next(approvalWithStatus("rejected"));
    await phone.next(agentFinished);

    expect(ledger.changes).toEqual([ENTRY.entry]);
    // The Profile answered, so the call no longer shows as uncertain.
    const later = await second.device();
    expect(threadOf(await later.next(isSnapshot)).uncertainCalls).toBeUndefined();
  });
});
