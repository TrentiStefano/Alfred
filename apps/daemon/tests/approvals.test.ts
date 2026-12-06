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
import {
  DEFAULT_MAIN_THREAD_ID,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-approval-owner-password";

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

describe("Approval loop for a parked Tool call", () => {
  const dirs: string[] = [];
  let server: DaemonServer | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    client?.close();
    client = undefined;
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Start a daemon whose model calls the fake `write` Tool, then reports its result. */
  async function startDaemon(dir: string, callId: string, firstTurn: boolean) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([
      ...(firstTurn
        ? [
            fauxAssistantMessage(
              fauxToolCall("alfred_save_note", { text: "Buy stamps" }, { id: callId }),
              { stopReason: "toolUse" },
            ),
          ]
        : []),
      (context: AiContext) => fauxAssistantMessage(`Result: ${toolResultText(context, callId)}`),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(dir, (sqlitePath, _owner, profileId, store) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    if (firstTurn) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const signIn = await fetch(`http://127.0.0.1:${String(server.port)}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const session = ProfileSessionSchema.parse(await signIn.json());
    client = await connect(server.port, session.token);
    return { client, store: profiles.store };
  }

  async function parkSaveNote(callId: string) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-approvals-"));
    dirs.push(dir);
    const daemon = await startDaemon(dir, callId, true);
    const snapshot = await daemon.client.next(isSnapshot);
    expect(snapshot.type === "snapshot" ? snapshot.thread.approvals : undefined).toEqual([]);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: `req-${callId}`,
        text: "Save a note to buy stamps",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    return { ...daemon, dir, approval };
  }

  it("parks the call, shows exactly what will run, and runs it once approved", async () => {
    const { client, store, approval } = await parkSaveNote("note-approve");

    expect(approval).toMatchObject({
      agentName: "Alfred",
      threadId: DEFAULT_MAIN_THREAD_ID,
      tool: "alfred_save_note",
      toolLabel: "Save a note",
      risk: "write",
      arguments: { text: "Buy stamps" },
      status: "pending",
    });
    expect(approval.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(approval.expiresAt) - Date.parse(approval.createdAt)).toBe(
      7 * 24 * 60 * 60 * 1000,
    );
    expect(store.demoNotes.list("owner")).toEqual([]);

    client.send({
      type: "approval_decision",
      requestId: "req-decide",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    expect(approvalOf(await client.next(approvalWithStatus("approved"))).id).toBe(approval.id);
    const finished = await client.next(agentFinished);
    expect(finished.type).toBe("delta");
    expect(store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });

  it("refuses an answer whose digest does not match the waiting call", async () => {
    const { client, store, approval } = await parkSaveNote("note-mismatch");

    client.send({
      type: "approval_decision",
      requestId: "req-mismatch",
      approvalId: approval.id,
      decision: "approve",
      digest: "0".repeat(64),
    });
    const error = await client.next((m) => m.type === "error");
    expect(error).toMatchObject({ code: "approval_mismatch", requestId: "req-mismatch" });

    client.send({
      type: "approval_decision",
      requestId: "req-unknown",
      approvalId: "apv-missing",
      decision: "approve",
      digest: approval.digest,
    });
    expect(await client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
      requestId: "req-unknown",
    });
    expect(store.demoNotes.list("owner")).toEqual([]);
  });

  it("tells the Agent the call was not approved, with the Profile's note", async () => {
    const { client, store, approval } = await parkSaveNote("note-reject");

    client.send({
      type: "approval_decision",
      requestId: "req-reject",
      approvalId: approval.id,
      decision: "reject",
      digest: approval.digest,
      note: "We already have stamps.",
    });
    const rejected = approvalOf(await client.next(approvalWithStatus("rejected")));
    expect(rejected.note).toBe("We already have stamps.");

    let reply = "";
    for (;;) {
      const message = await client.next((m) => m.type === "delta");
      if (message.type !== "delta") continue;
      if (message.event.kind === "text_delta") reply += message.event.delta;
      if (message.event.kind === "turn_finish" && reply.length > 0) break;
    }
    expect(reply).toContain("did not approve this call");
    expect(reply).toContain("We already have stamps.");
    expect(store.demoNotes.list("owner")).toEqual([]);

    client.send({
      type: "approval_decision",
      requestId: "req-again",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    expect(await client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
  });

  it("accepts only the first of two answers sent at once, and acts on that one", async () => {
    const { client, store, approval } = await parkSaveNote("note-race");

    client.send({
      type: "approval_decision",
      requestId: "req-first",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    client.send({
      type: "approval_decision",
      requestId: "req-second",
      approvalId: approval.id,
      decision: "reject",
      digest: approval.digest,
      note: "Too late",
    });

    expect(approvalOf(await client.next(approvalWithStatus("approved"))).id).toBe(approval.id);
    expect(await client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
      requestId: "req-second",
    });
    await client.next(agentFinished);
    expect(store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });

  it("keeps a waiting call across a daemon restart and runs it once", async () => {
    const parked = await parkSaveNote("note-restart");
    parked.client.close();
    await server?.close();
    server = undefined;

    const { client, store } = await startDaemon(parked.dir, "note-restart", false);
    const snapshot = await client.next(isSnapshot);
    const waiting = snapshot.type === "snapshot" ? (snapshot.thread.approvals ?? []) : [];
    expect(waiting.map((approval) => approval.id)).toEqual([parked.approval.id]);

    client.send({
      type: "approval_decision",
      requestId: "req-after-restart",
      approvalId: parked.approval.id,
      decision: "approve",
      digest: parked.approval.digest,
    });
    await client.next(approvalWithStatus("approved"));
    await client.next(agentFinished);
    expect(store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });
});
