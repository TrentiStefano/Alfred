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
  openProfiles,
  startDaemonServer,
  type DaemonServer,
  type ProfileStore,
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
    hooks: {
      /** The clock Approvals expire by. */
      clock?: { now: number };
      /** Runs before the daemon starts, such as to watch Approvals it expires on start. */
      beforeStart?: (store: ProfileStore) => void;
      /** Receives what the Agent was told about the call. */
      onToolResult?: (text: string) => void;
      /** Replies for turns after the one that made the call, such as for queued Owner messages. */
      laterReplies?: string[];
    } = {},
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
      (context: AiContext) => {
        const text = toolResultText(context, callId);
        hooks.onToolResult?.(text);
        return fauxAssistantMessage(`Result: ${text}`);
      },
      ...(hooks.laterReplies ?? []).map((reply) => fauxAssistantMessage(reply)),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const { clock } = hooks;
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      clock === undefined ? {} : { now: () => clock.now },
    );
    if (firstTurn) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    hooks.beforeStart?.(profiles.store);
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

  async function stopDaemon(): Promise<void> {
    client?.close();
    client = undefined;
    await server?.close();
    server = undefined;
  }

  async function newDir(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), "alfred-approvals-"));
    dirs.push(dir);
    return Promise.resolve(dir);
  }

  async function parkSaveNote(callId: string, laterReplies?: string[]) {
    const dir = await newDir();
    const daemon = await startDaemon(
      dir,
      callId,
      true,
      undefined,
      laterReplies === undefined ? {} : { laterReplies },
    );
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
    expect(store.shoppingListOperations("owner")).toEqual([]);
    expect(store.shoppingListItems("shared")).toEqual([]);
  });

  it("sends a batch that needs the Owner's review to the Owner's inbox", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "shopping-owner-review", true, {
      name: "shopping_list_add_batch",
      arguments: { listId: "shared", items: ["Tea"] },
    });
    daemon.store.setShoppingListEnabled(true);
    daemon.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "owner_explicit", tool: "shopping_list_add_batch", required: true },
    );
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-owner-review",
        text: "Add tea",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    expect(daemon.store.approvals.waiting("owner").map((a) => a.id)).toEqual([approval.id]);

    daemon.client.send({
      type: "approval_decision",
      requestId: "req-owner-review-approve",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await daemon.client.next(approvalWithStatus("approved"));
    expect(daemon.store.shoppingListItems("shared").map((item) => item.text)).toEqual(["Tea"]);
  });

  it("asks for the Profile's password before approving a destructive call", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "note-delete", true, {
      name: "alfred_delete_note",
      arguments: { text: "Buy stamps" },
    });
    daemon.store.demoNotes.save("owner", "seed", "Buy stamps");
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-note-delete",
        text: "Delete the stamps note",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ tool: "alfred_delete_note", risk: "destructive" });
    const approve = (requestId: string, password?: string) => {
      daemon.client.send({
        type: "approval_decision",
        requestId,
        approvalId: approval.id,
        decision: "approve",
        digest: approval.digest,
        ...(password === undefined ? {} : { password }),
      });
    };

    approve("req-no-password");
    expect(await daemon.client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_password_required",
      requestId: "req-no-password",
    });
    approve("req-wrong-password", "not-the-owner-password");
    expect(await daemon.client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_password_rejected",
      requestId: "req-wrong-password",
    });
    expect(daemon.store.approvals.waiting("owner").map((a) => a.id)).toEqual([approval.id]);
    expect(daemon.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);

    approve("req-right-password", OWNER_PASSWORD);
    await daemon.client.next(approvalWithStatus("approved"));
    await daemon.client.next(agentFinished);
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });

  it("rejects a destructive call without asking for the password", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "note-delete-reject", true, {
      name: "alfred_delete_note",
      arguments: { text: "Buy stamps" },
    });
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-note-delete-reject",
        text: "Delete the stamps note",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    daemon.client.send({
      type: "approval_decision",
      requestId: "req-reject-destructive",
      approvalId: approval.id,
      decision: "reject",
      digest: approval.digest,
    });
    expect(approvalOf(await daemon.client.next(approvalWithStatus("rejected"))).id).toBe(
      approval.id,
    );
  });

  /** Creates a Profile with a usable session, the way the Owner and that person would. */
  async function addMember(origin: string, ownerToken: string, store: ProfileStore) {
    const username = "example-member";
    await store.create(ownerToken, username, "a-temporary-member-password");
    const temporary = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password: "a-temporary-member-password" }),
        })
      ).json(),
    );
    const session = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/password`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${temporary.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ password: "example-member-password" }),
        })
      ).json(),
    );
    const id = store.identity(session.token)?.id ?? "";
    return { username, id, token: session.token };
  }

  it("routes an Approval to the Owner when the Owner's explicit rule covers the Tool", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "note-owner-rule", true);
    await daemon.client.next(isSnapshot);
    const member = await addMember(daemon.origin, daemon.token, daemon.store);
    daemon.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "owner_explicit", tool: "alfred_save_note", required: true },
    );
    const port = server?.port ?? 0;
    const memberClient = await connect(port, member.token);
    await memberClient.next(isSnapshot);

    memberClient.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-member-note",
        text: "Save a note to buy stamps",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    expect(approval.requestedBy).toBe(member.username);
    expect(daemon.store.approvals.waiting(member.id)).toEqual([]);

    memberClient.send({
      type: "approval_decision",
      requestId: "req-member-self-approve",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    expect(await memberClient.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });

    daemon.client.send({
      type: "approval_decision",
      requestId: "req-owner-approves",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await daemon.client.next(approvalWithStatus("approved"));
    await memberClient.next(agentFinished);
    expect(daemon.store.demoNotes.list(member.id)).toEqual(["Buy stamps"]);
    memberClient.close();
  });

  it("sends other Approvals only to the Profile whose Agent made the call", async () => {
    const dir = await newDir();
    const daemon = await startDaemon(dir, "note-member-own", true);
    await daemon.client.next(isSnapshot);
    const member = await addMember(daemon.origin, daemon.token, daemon.store);
    const memberClient = await connect(server?.port ?? 0, member.token);
    await memberClient.next(isSnapshot);

    memberClient.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-member-own",
        text: "Save a note to buy stamps",
      }),
    );
    const approval = approvalOf(await memberClient.next(approvalWithStatus("pending")));
    expect(approval.requestedBy).toBeUndefined();
    expect(daemon.store.approvals.waiting("owner")).toEqual([]);

    daemon.client.send({
      type: "approval_decision",
      requestId: "req-owner-not-asked",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    expect(await daemon.client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
    expect(daemon.store.demoNotes.list(member.id)).toEqual([]);
    memberClient.close();
  });

  it("checks Standing Approvals when the call runs, not when the Agent started", async () => {
    const dir = await newDir();
    let told: (text: string) => void = () => undefined;
    const agentTold = new Promise<string>((resolve) => {
      told = resolve;
    });
    const daemon = await startDaemon(dir, "note-standing", true, undefined, {
      onToolResult: (text) => {
        told(text);
      },
    });
    await daemon.client.next(isSnapshot);
    const owner = { id: "owner", owner: true };
    const tool = "alfred_save_note";
    daemon.store.approvals.change(owner, { kind: "standing_allowed", tool, allowed: true });
    daemon.store.approvals.change(owner, { kind: "standing_approval", tool, granted: true });

    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-note-standing",
        text: "Save a note to buy stamps",
      }),
    );
    expect(await agentTold).toBe("Saved the note: Buy stamps");
    expect(daemon.store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
    expect(daemon.store.approvals.waiting("owner")).toEqual([]);
  });

  it("does not run an approved call whose rules became stricter before it ran", async () => {
    const dir = await newDir();
    let told: (text: string) => void = () => undefined;
    const agentTold = new Promise<string>((resolve) => {
      told = resolve;
    });
    const daemon = await startDaemon(dir, "note-reclassified", true, undefined, {
      onToolResult: (text) => {
        told(text);
      },
    });
    await daemon.client.next(isSnapshot);
    daemon.client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId: "req-note-reclassified",
        text: "Save a note to buy stamps",
      }),
    );
    const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
    daemon.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "risk_level", tool: "alfred_save_note", risk: "destructive" },
    );

    daemon.client.send({
      type: "approval_decision",
      requestId: "req-reclassified-approve",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await daemon.client.next(approvalWithStatus("approved"));
    expect(await agentTold).toContain("rules for this call changed");
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });
  it("expires an unanswered Approval after 7 days, across a restart, exactly once", async () => {
    const clock = { now: Date.now() };
    const parked = await (async () => {
      const dir = await newDir();
      const daemon = await startDaemon(dir, "note-expiry", true, undefined, { clock });
      await daemon.client.next(isSnapshot);
      daemon.client.send(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "req-note-expiry",
          text: "Save a note to buy stamps",
        }),
      );
      const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));
      return { dir, approval };
    })();
    await stopDaemon();

    clock.now += 7 * 24 * 60 * 60 * 1000;
    const expired: Approval[] = [];
    let told: (text: string) => void = () => undefined;
    const agentTold = new Promise<string>((resolve) => {
      told = resolve;
    });
    const restarted = await startDaemon(parked.dir, "note-expiry", false, undefined, {
      clock,
      beforeStart: (store) => {
        store.approvals.subscribeAll((approval) => {
          if (approval.status === "expired") expired.push(approval);
        });
      },
      onToolResult: (text) => {
        told(text);
      },
    });
    expect(await agentTold).toContain("expired");
    expect(expired.map((approval) => approval.id)).toEqual([parked.approval.id]);
    expect(restarted.store.approvals.waiting("owner")).toEqual([]);
    expect(restarted.store.demoNotes.list("owner")).toEqual([]);

    // A later answer finds nothing waiting, and another restart expires nothing again.
    restarted.client.send({
      type: "approval_decision",
      requestId: "req-after-expiry",
      approvalId: parked.approval.id,
      decision: "approve",
      digest: parked.approval.digest,
    });
    expect(await restarted.client.next((m) => m.type === "error")).toMatchObject({
      code: "approval_unavailable",
    });
    await stopDaemon();
    const expiredAgain: Approval[] = [];
    await startDaemon(parked.dir, "note-expiry", false, undefined, {
      clock,
      beforeStart: (store) => {
        store.approvals.subscribeAll((approval) => {
          if (approval.status === "expired") expiredAgain.push(approval);
        });
      },
    });
    expect(expiredAgain).toEqual([]);
  });

  it("clears a Shopping List batch from the inbox when it is answered on the Page", async () => {
    const { client, store, origin, token, approval } = await parkShoppingBatch("shopping-page");
    const operation = store.shoppingListOperations("owner")[0];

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

describe("Owner messages sent while an Approval waits", () => {
  const dirs: string[] = [];
  let server: DaemonServer | undefined;
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(dir: string, firstTurn: boolean, bootstrap = firstTurn) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([
      ...(firstTurn
        ? [
            fauxAssistantMessage(
              fauxToolCall("alfred_save_note", { text: "Buy stamps" }, { id: "queued" }),
              { stopReason: "toolUse" },
            ),
          ]
        : []),
      fauxAssistantMessage("Saved."),
      fauxAssistantMessage("Envelopes noted."),
      fauxAssistantMessage("Glue noted."),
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
    if (bootstrap) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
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
    return { device, store: profiles.store };
  }

  const queuedRequests = (m: DaemonMessage): string[] | undefined =>
    m.type === "delta" && m.event.kind === "queued"
      ? m.event.messages.map((message) => message.requestId)
      : undefined;
  const isQueued = (requestIds: string[]) => (m: DaemonMessage) =>
    JSON.stringify(queuedRequests(m)) === JSON.stringify(requestIds);
  const ackFor = (requestId: string) => (m: DaemonMessage) =>
    m.type === "ack" && m.requestId === requestId;
  const ownerMessage = (requestId: string) => (m: DaemonMessage) =>
    m.type === "delta" &&
    m.event.kind === "turn_start" &&
    m.event.role === "owner" &&
    m.event.requestId === requestId;
  const submit = (requestId: string, text: string) =>
    createSubmitMessage({ threadId: DEFAULT_MAIN_THREAD_ID, requestId, text });

  async function park() {
    const dir = mkdtempSync(join(tmpdir(), "alfred-queued-"));
    dirs.push(dir);
    const daemon = await start(dir, true);
    const client = await daemon.device();
    await client.next(isSnapshot);
    client.send(submit("req-park", "Save a note to buy stamps"));
    const approval = approvalOf(await client.next(approvalWithStatus("pending")));
    return { ...daemon, dir, client, approval };
  }

  it("shows the message as queued until the Agent picks it up after the Approval", async () => {
    const { client, device, store, approval } = await park();

    client.send(submit("req-envelopes", "Also buy envelopes"));
    await client.next(ackFor("req-envelopes"));
    const queued = await client.next(isQueued(["req-envelopes"]));
    const [message] =
      queued.type === "delta" && queued.event.kind === "queued" ? queued.event.messages : [];
    expect(message).toEqual({
      id: message?.id,
      requestId: "req-envelopes",
      text: "Also buy envelopes",
    });
    expect(message?.id).toMatch(/^queued-/);

    // A reload, or another device, sees it queued too.
    const reloaded = await device();
    const snapshot = await reloaded.next(isSnapshot);
    // The same queued message, under the same id.
    expect(snapshot.type === "snapshot" ? snapshot.thread.queued : undefined).toEqual([message]);
    expect(
      snapshot.type === "snapshot"
        ? snapshot.thread.messages.some((m) => m.requestId === "req-envelopes")
        : true,
    ).toBe(false);

    client.send({
      type: "approval_decision",
      requestId: "req-decide",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await client.next(approvalWithStatus("approved"));
    await client.next(ownerMessage("req-envelopes"));
    await client.next(isQueued([]));
    expect(store.demoNotes.list("owner")).toEqual(["Buy stamps"]);
  });

  it("answers an Approval sent right behind a submit on the same connection", async () => {
    const { client, approval } = await park();

    client.send(submit("req-glue", "Also buy glue"));
    client.send({
      type: "approval_decision",
      requestId: "req-decide",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
    });
    await client.next(ackFor("req-glue"));
    await client.next(approvalWithStatus("approved"));
    await client.next(ownerMessage("req-glue"));
  });

  it("keeps a queued message across a daemon restart", async () => {
    const parked = await park();
    parked.client.send(submit("req-envelopes", "Also buy envelopes"));
    await parked.client.next(isQueued(["req-envelopes"]));
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;

    const { device } = await start(parked.dir, false);
    const client = await device();
    const snapshot = await client.next(isSnapshot);
    expect(
      snapshot.type === "snapshot" ? snapshot.thread.queued?.map((m) => m.requestId) : undefined,
    ).toEqual(["req-envelopes"]);
  });

  it("never shows a message as queued when the Agent is free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-queued-"));
    dirs.push(dir);
    const { device } = await start(dir, false, true);
    const client = await device();
    await client.next(isSnapshot);
    const seen: DaemonMessage[] = [];
    client.send(submit("req-hello", "Hello"));
    for (;;) {
      const message = await client.next(() => true);
      seen.push(message);
      if (message.type === "delta" && message.event.kind === "turn_finish" && seen.length > 3) {
        if (seen.some((m) => m.type === "delta" && m.event.kind === "text_delta")) break;
      }
    }
    expect(seen.some((m) => (queuedRequests(m) ?? []).length > 0)).toBe(false);
  });
});

describe("Approval rules in force when a call runs", () => {
  const OWNER = { id: "owner", owner: true };
  const MEMBER = { id: "member", owner: false };
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function rules() {
    const dir = mkdtempSync(join(tmpdir(), "alfred-approval-rules-"));
    dirs.push(dir);
    const store = openProfiles(join(dir, "profiles.sqlite"));
    return {
      approvals: store.approvals,
      close: () => {
        store.close();
      },
    };
  }

  it("asks the caller for write and destructive calls by default", () => {
    const { approvals, close } = rules();
    expect(approvals.route("member", "notes", "read")).toEqual({ ask: false });
    expect(approvals.route("member", "notes", "write")).toEqual({
      ask: true,
      risk: "write",
      deciderId: "member",
    });
    expect(approvals.route("member", "notes", "destructive")).toMatchObject({
      risk: "destructive",
      deciderId: "member",
    });
    close();
  });

  it("lets a Standing Approval cover write calls but never destructive ones", () => {
    const { approvals, close } = rules();
    const tool = "alfred_save_note";
    approvals.change(OWNER, { kind: "standing_allowed", tool, allowed: true });
    approvals.change(MEMBER, { kind: "standing_approval", tool, granted: true });
    expect(approvals.route("member", tool, "write")).toMatchObject({ ask: false });
    expect(approvals.route("member", tool, "destructive")).toMatchObject({ ask: true });
    expect(approvals.route("other", tool, "write")).toMatchObject({ ask: true });

    approvals.change(MEMBER, { kind: "standing_approval", tool, granted: false });
    expect(approvals.route("member", tool, "write")).toMatchObject({ ask: true });
    close();
  });

  it("applies a Standing Approval only while the Owner allows them for the Tool", () => {
    const { approvals, close } = rules();
    const tool = "alfred_save_note";
    approvals.change(OWNER, { kind: "standing_allowed", tool, allowed: true });
    approvals.change(MEMBER, { kind: "standing_approval", tool, granted: true });
    approvals.change(OWNER, { kind: "standing_allowed", tool, allowed: false });
    expect(approvals.route("member", tool, "write")).toMatchObject({ ask: true });

    approvals.change(OWNER, { kind: "standing_allowed", tool, allowed: true });
    expect(approvals.route("member", tool, "write")).toMatchObject({ ask: false });
    close();
  });

  it("applies the Owner's baseline and only a Profile's stricter level", () => {
    const { approvals, close } = rules();
    const tool = "alfred_save_note";
    approvals.change(OWNER, { kind: "risk_level", tool, risk: "read" });
    expect(approvals.route("member", tool, "write")).toEqual({ ask: false });

    approvals.change(MEMBER, { kind: "profile_risk_level", tool, risk: "write" });
    expect(approvals.route("member", tool, "write")).toMatchObject({ risk: "write" });
    expect(approvals.route("other", tool, "write")).toEqual({ ask: false });

    // The Owner's baseline rising past a Profile's own level makes the baseline apply.
    approvals.change(OWNER, { kind: "risk_level", tool, risk: "destructive" });
    expect(approvals.route("member", tool, "write")).toMatchObject({ risk: "destructive" });
    close();
  });

  it("asks the Owner whenever the Owner's explicit rule covers the Tool", () => {
    const { approvals, close } = rules();
    const tool = "alfred_save_note";
    approvals.change(OWNER, { kind: "standing_allowed", tool, allowed: true });
    approvals.change(MEMBER, { kind: "standing_approval", tool, granted: true });
    approvals.change(OWNER, { kind: "owner_explicit", tool, required: true });
    expect(approvals.route("member", tool, "write")).toEqual({
      ask: true,
      risk: "write",
      deciderId: "owner",
    });

    approvals.change(OWNER, { kind: "owner_explicit", tool, required: false });
    expect(approvals.route("member", tool, "write")).toMatchObject({ ask: false });
    close();
  });
});
