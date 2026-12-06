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

  /**
   * Start a daemon whose model makes `call` (on the first turn only), then reports the Tool's result.
   * The default call is the fake `write` Tool.
   */
  async function startDaemon(
    dir: string,
    callId: string,
    firstTurn: boolean,
    call: { name: string; arguments: Record<string, unknown> } = {
      name: "alfred_save_note",
      arguments: { text: "Buy stamps" },
    },
  ) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([
      ...(firstTurn
        ? [
            fauxAssistantMessage(fauxToolCall(call.name, call.arguments as never, { id: callId }), {
              stopReason: "toolUse",
            }),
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
        shoppingLists: { store, profileId },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    if (firstTurn) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const signIn = await fetch(`${origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const session = ProfileSessionSchema.parse(await signIn.json());
    client = await connect(server.port, session.token);
    const port = server.port;
    return {
      client,
      store: profiles.store,
      origin,
      token: session.token,
      /** Another device signed in as the same Profile. */
      secondDevice: () => connect(port, session.token),
    };
  }

  async function newDir(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "alfred-approvals-"));
    dirs.push(dir);
    return Promise.resolve(dir);
  }

  async function parkSaveNote(callId: string) {
    const dir = await newDir();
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

  it("shows an answer from one device on the Profile's other devices", async () => {
    const parked = await parkSaveNote("note-devices");
    const other = await parked.secondDevice();
    const otherSnapshot = await other.next(isSnapshot);
    expect(
      otherSnapshot.type === "snapshot" ? otherSnapshot.thread.approvals?.map((a) => a.id) : [],
    ).toEqual([parked.approval.id]);

    other.send({
      type: "approval_decision",
      requestId: "req-other-device",
      approvalId: parked.approval.id,
      decision: "approve",
      digest: parked.approval.digest,
    });
    expect(approvalOf(await parked.client.next(approvalWithStatus("approved"))).id).toBe(
      parked.approval.id,
    );
    expect(approvalOf(await other.next(approvalWithStatus("approved"))).id).toBe(
      parked.approval.id,
    );
    other.close();
  });

  async function parkShoppingBatch(callId: string) {
    const dir = await newDir();
    const daemon = await startDaemon(dir, callId, true, {
      name: "shopping_list_add_batch",
      arguments: { listId: "shared", items: ["Flour", "Olive oil"] },
    });
    daemon.store.setShoppingListEnabled(true);
    daemon.store.setShoppingListAgentPolicy("explicit", false);
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: `req-${callId}`,
        text: "Add flour and olive oil",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    await daemon.client.next(agentFinished);
    return { ...daemon, approval };
  }

  it("puts a Shopping List batch in the inbox and applies it when approved there", async () => {
    const { client, store, approval } = await parkShoppingBatch("shopping-inbox");

    expect(approval).toMatchObject({
      tool: "shopping_list_add_batch",
      toolLabel: "Add to a Shopping List",
      risk: "write",
      arguments: { list: "Shared list", items: ["Flour", "Olive oil"] },
    });
    expect(store.shoppingListItems("shared")).toEqual([]);

    client.send({
      type: "approval_decision",
      requestId: "req-shopping-approve",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await client.next(approvalWithStatus("approved"));
    expect(store.shoppingListItems("shared").map((item) => item.text)).toEqual([
      "Flour",
      "Olive oil",
    ]);
  });

  it("keeps the inbox and the batch in step when approving can no longer apply it", async () => {
    const { client, store, approval } = await parkShoppingBatch("shopping-disabled");
    store.setShoppingListEnabled(false);

    client.send({
      type: "approval_decision",
      requestId: "req-after-disable",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    const rejected = approvalOf(await client.next(approvalWithStatus("rejected")));
    expect(rejected.note).toBe("This could no longer be applied, so nothing changed.");
    expect(store.shoppingListOperations("owner", false)).toEqual([]);
    expect(store.shoppingListItems("shared")).toEqual([]);
  });

  it("leaves batches that need the Owner's review out of the inbox", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "shopping-owner-review", true, {
      name: "shopping_list_add_batch",
      arguments: { listId: "shared", items: ["Tea"] },
    });
    daemon.store.setShoppingListEnabled(true);
    daemon.store.setShoppingListAgentPolicy("explicit", true);
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-owner-review",
        text: "Add tea",
      }),
    );
    await daemon.client.next(
      (m) =>
        m.type === "delta" &&
        m.event.kind === "text_delta" &&
        m.event.delta.includes("Approval requested"),
    );
    expect(daemon.store.approvals.waiting("owner")).toEqual([]);
    expect(daemon.store.shoppingListOperations("owner", true)).toHaveLength(1);
  });

  it("clears a Shopping List batch from the inbox when it is answered on the Page", async () => {
    const { client, store, origin, token, approval } = await parkShoppingBatch("shopping-page");
    const operation = store.shoppingListOperations("owner", false)[0];

    const response = await fetch(`${origin}/auth/shopping-list/operations/${operation?.id ?? ""}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(response.status).toBe(200);
    expect(approvalOf(await client.next(approvalWithStatus("rejected"))).id).toBe(approval.id);

    client.send({
      type: "approval_decision",
      requestId: "req-too-late",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    expect(await client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
    expect(store.shoppingListItems("shared")).toEqual([]);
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
