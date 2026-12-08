import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  PermissionsSchema,
  ProfileSessionSchema,
  RuleHistorySchema,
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
} from "../index.ts";

const OWNER_PASSWORD = "example-shopping-owner-password";
const MEMBER = "example-member";
const MEMBER_PASSWORD = "example-member-password";
const BATCH_TOOL = "shopping_list_add_batch";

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
/** Waits until the Agent has answered the message sent as `requestId`. */
async function agentAnswered(client: Client, requestId: string): Promise<void> {
  const sent = await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_start" && m.event.requestId === requestId,
  );
  const sentSeq = sent.type === "delta" ? sent.seq : 0;
  const reply = await client.next(
    (m) =>
      m.type === "delta" &&
      m.seq > sentSeq &&
      m.event.kind === "turn_start" &&
      m.event.role === "agent",
  );
  const replyId =
    reply.type === "delta" && reply.event.kind === "turn_start" ? reply.event.messageId : "";
  await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId === replyId,
  );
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

type LegacyMode = "explicit" | "automatic" | "standing";

describe("Shopping List batches on the shared Approval rules", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;
  let starts = 0;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A database as a daemon before the shared rules left it: the Owner, a Profile with edit access to
   * the shared list, and the Shopping List's own Agent policy, with the member's per-list Standing
   * grant when `memberGrant` is set.
   */
  async function legacyDatabase(policy: {
    mode: LegacyMode;
    ownerExplicit: boolean;
    memberGrant?: boolean;
  }): Promise<{ dir: string; memberToken: string }> {
    const dir = mkdtempSync(join(tmpdir(), "alfred-shopping-rules-"));
    dirs.push(dir);
    const path = join(dir, "profiles.sqlite");
    const store = openProfiles(path);
    await store.bootstrap("owner", OWNER_PASSWORD);
    const owner = await store.signIn("owner", OWNER_PASSWORD);
    await store.create(owner?.token ?? "", MEMBER, "a-temporary-member-password");
    const temporary = await store.signIn(MEMBER, "a-temporary-member-password");
    const member = await store.changePassword(temporary?.token ?? "", MEMBER_PASSWORD);
    store.setShoppingListEnabled(true);
    store.setShoppingListAccess(MEMBER, "edit");
    const memberId = store.identity(member?.token ?? "")?.id ?? "";
    store.close();

    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE IF NOT EXISTS shopping_list_standing_grants (
        profile_id TEXT NOT NULL REFERENCES profiles(id), tool TEXT NOT NULL,
        list_id TEXT NOT NULL REFERENCES shopping_lists(id),
        PRIMARY KEY(profile_id, tool, list_id)
      );
      DELETE FROM shopping_list_migrations WHERE name = 'agent_policy_moved_to_rules';
    `);
    const setting = db.prepare(
      "INSERT INTO shopping_list_settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    setting.run("agent_policy", policy.mode);
    setting.run("owner_explicit", String(policy.ownerExplicit));
    if (policy.memberGrant === true) {
      db.prepare("INSERT INTO shopping_list_standing_grants VALUES (?, ?, 'shared')").run(
        memberId,
        BATCH_TOOL,
      );
    }
    db.close();
    return { dir, memberToken: member?.token ?? "" };
  }

  /** Start the daemon on `dir`. Its model adds `batches` to the shared list, one per turn. */
  async function startDaemon(dir: string, batches: string[][] = []) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    starts += 1;
    faux.setResponses(
      batches.flatMap((items, index) => {
        // Each start makes new call ids, so a restarted Agent never mistakes one for a call it made.
        const callId = `batch-${String(starts)}-${String(index)}`;
        return [
          fauxAssistantMessage(
            fauxToolCall(BATCH_TOOL, { listId: "shared", items }, { id: callId }),
            { stopReason: "toolUse" },
          ),
          (context: AiContext) =>
            fauxAssistantMessage(`Result: ${toolResultText(context, callId)}`),
        ];
      }),
    );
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
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;
    const ownerSession = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    );

    async function request(path: string, token: string, body?: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    }

    return {
      store: profiles.store,
      ownerToken: ownerSession.token,
      request,
      async device(token: string) {
        const client = await connect(port, token);
        clients.push(client);
        await client.next(isSnapshot);
        return client;
      },
      async batchRules(token: string) {
        const { tools } = PermissionsSchema.parse((await request("/auth/permissions", token)).body);
        return tools.find((tool) => tool.tool === BATCH_TOOL);
      },
      async history() {
        return RuleHistorySchema.parse(
          (await request("/auth/permissions/history", ownerSession.token)).body,
        ).changes;
      },
      async regrantNotice(token: string) {
        const permissions = (await request("/auth/permissions", token)).body as {
          regrantNotice?: boolean;
        };
        const shoppingList = (await request("/auth/shopping-list", token)).body as {
          regrantNotice?: boolean;
        };
        return { permissions: permissions.regrantNotice, shoppingList: shoppingList.regrantNotice };
      },
    };
  }

  async function restart(dir: string, batches: string[][] = []) {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    return startDaemon(dir, batches);
  }

  function addBatch(client: Client, requestId: string): void {
    client.send(
      createSubmitMessage({ threadId: DEFAULT_MAIN_THREAD_ID, requestId, text: "Add the items" }),
    );
  }

  it("turns the Owner-explicit switch into the Owner's explicit Approval, once", async () => {
    const { dir, memberToken } = await legacyDatabase({ mode: "explicit", ownerExplicit: true });
    const daemon = await startDaemon(dir, [["Tea"]]);

    expect(await daemon.batchRules(daemon.ownerToken)).toMatchObject({
      ownerExplicit: true,
      standingAllowed: false,
    });
    expect(await daemon.history()).toMatchObject([
      {
        actor: null,
        tool: BATCH_TOOL,
        kind: "owner_explicit",
        profile: null,
        from: false,
        to: true,
      },
    ]);

    const ownerDevice = await daemon.device(daemon.ownerToken);
    const memberDevice = await daemon.device(memberToken);
    addBatch(memberDevice, "req-member-batch");
    const approval = approvalOf(await ownerDevice.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ tool: BATCH_TOOL, risk: "write", requestedBy: MEMBER });

    const page = await daemon.request("/auth/shopping-list/operations", daemon.ownerToken);
    const operationId = (page.body as { operations: { id: string }[] }).operations[0]?.id ?? "";
    expect(
      (
        await daemon.request(`/auth/shopping-list/operations/${operationId}`, memberToken, {
          decision: "approve",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await daemon.request(`/auth/shopping-list/operations/${operationId}`, daemon.ownerToken, {
          decision: "approve",
        })
      ).status,
    ).toBe(200);
    await ownerDevice.next(approvalWithStatus("approved"));
    expect(daemon.store.shoppingListItems("shared").map((item) => item.text)).toEqual(["Tea"]);

    // The Owner turns the rule off; starting again must not bring it back.
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: BATCH_TOOL,
      required: false,
    });
    const again = await restart(dir);
    expect(await again.batchRules(again.ownerToken)).toMatchObject({ ownerExplicit: false });
    expect(await again.history()).toHaveLength(2);
  });

  it("makes batches ask the calling Profile where the list ran them automatically", async () => {
    const { dir, memberToken } = await legacyDatabase({ mode: "automatic", ownerExplicit: false });
    const daemon = await startDaemon(dir, [["Rice"]]);

    const dropped = {
      actor: null,
      tool: BATCH_TOOL,
      kind: "shopping_list_automatic",
      profile: null,
      from: true,
      to: false,
    };
    expect(await daemon.history()).toMatchObject([dropped]);
    expect(await daemon.batchRules(memberToken)).toMatchObject({
      ownerExplicit: false,
      standingAllowed: false,
      standingApproval: false,
    });
    const memberDevice = await daemon.device(memberToken);
    addBatch(memberDevice, "req-automatic");
    const approval = approvalOf(await memberDevice.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ tool: BATCH_TOOL, risk: "write" });
    expect(approval.requestedBy).toBeUndefined();
    expect(daemon.store.shoppingListItems("shared")).toEqual([]);

    const again = await restart(dir);
    expect(await again.history()).toMatchObject([dropped]);
  });

  it("lets Profiles grant Standing Approval, drops per-list grants and asks to grant again", async () => {
    const { dir, memberToken } = await legacyDatabase({
      mode: "standing",
      ownerExplicit: false,
      memberGrant: true,
    });
    const daemon = await startDaemon(dir, [["Flour"], ["Sugar"]]);

    expect(await daemon.history()).toMatchObject([
      { actor: null, tool: BATCH_TOOL, kind: "standing_allowed", from: false, to: true },
      {
        actor: null,
        tool: BATCH_TOOL,
        kind: "standing_approval",
        profile: MEMBER,
        from: true,
        to: false,
      },
    ]);
    expect(await daemon.batchRules(memberToken)).toMatchObject({
      standingAllowed: true,
      standingApproval: false,
    });
    expect(await daemon.regrantNotice(memberToken)).toEqual({
      permissions: true,
      shoppingList: true,
    });
    expect(await daemon.regrantNotice(daemon.ownerToken)).toEqual({
      permissions: false,
      shoppingList: false,
    });

    // The per-list grant no longer lets the batch through.
    const memberDevice = await daemon.device(memberToken);
    addBatch(memberDevice, "req-regrant");
    const asked = approvalOf(await memberDevice.next(approvalWithStatus("pending")));
    await agentAnswered(memberDevice, "req-regrant");
    expect(daemon.store.shoppingListItems("shared")).toEqual([]);
    memberDevice.send({
      type: "approval_decision",
      requestId: "req-regrant-reject",
      approvalId: asked.id,
      decision: "reject",
      digest: asked.digest,
    });
    await memberDevice.next(approvalWithStatus("rejected"));

    expect(
      (await daemon.request("/auth/permissions/regrant-notice", memberToken, { dismissed: true }))
        .status,
    ).toBe(200);
    expect(await daemon.regrantNotice(memberToken)).toEqual({
      permissions: false,
      shoppingList: false,
    });

    // Granted again on the Permissions page, the member's next batch runs unasked.
    expect(
      (
        await daemon.request("/auth/permissions/rules", memberToken, {
          kind: "standing_approval",
          tool: BATCH_TOOL,
          granted: true,
        })
      ).status,
    ).toBe(200);
    addBatch(memberDevice, "req-granted");
    await agentAnswered(memberDevice, "req-granted");
    expect(daemon.store.approvals.waiting(daemon.store.identity(memberToken)?.id ?? "")).toEqual(
      [],
    );
    expect(daemon.store.shoppingListItems("shared").map((item) => item.text)).toEqual(["Sugar"]);
    expect(
      (await daemon.request("/auth/permissions/standing-calls", memberToken)).body,
    ).toMatchObject({ calls: [{ tool: BATCH_TOOL, profile: MEMBER }] });

    // Starting again neither brings the notice back nor undoes the new grant.
    const again = await restart(dir);
    expect(await again.regrantNotice(memberToken)).toEqual({
      permissions: false,
      shoppingList: false,
    });
    expect(await again.history()).toHaveLength(3);
    expect(await again.batchRules(memberToken)).toMatchObject({ standingApproval: true });
  });

  it("dismisses the grant-again notice from the Permissions page too", async () => {
    const { dir, memberToken } = await legacyDatabase({
      mode: "standing",
      ownerExplicit: true,
      memberGrant: true,
    });
    const daemon = await startDaemon(dir);
    expect(await daemon.history()).toHaveLength(3);
    expect(
      (await daemon.request("/auth/permissions/regrant-notice", memberToken, { dismissed: true }))
        .status,
    ).toBe(200);
    expect(await daemon.regrantNotice(memberToken)).toEqual({
      permissions: false,
      shoppingList: false,
    });
  });

  it("asks for the password before a batch raised to destructive is approved", async () => {
    const { dir, memberToken } = await legacyDatabase({ mode: "explicit", ownerExplicit: false });
    const daemon = await startDaemon(dir, [["Salt"]]);
    await daemon.request("/auth/permissions/rules", memberToken, {
      kind: "profile_risk_level",
      tool: BATCH_TOOL,
      risk: "destructive",
    });
    const memberDevice = await daemon.device(memberToken);
    addBatch(memberDevice, "req-destructive");
    const approval = approvalOf(await memberDevice.next(approvalWithStatus("pending")));
    expect(approval).toMatchObject({ tool: BATCH_TOOL, risk: "destructive" });

    const operations = await daemon.request("/auth/shopping-list/operations", memberToken);
    const operationId = (operations.body as { operations: { id: string }[] }).operations[0]?.id;
    expect(
      await daemon.request(`/auth/shopping-list/operations/${operationId ?? ""}`, memberToken, {
        decision: "approve",
      }),
    ).toEqual({ status: 409, body: { resolved: false, error: "approval_password_required" } });
    expect(daemon.store.shoppingListItems("shared")).toEqual([]);

    memberDevice.send({
      type: "approval_decision",
      requestId: "req-destructive-approve",
      approvalId: approval.id,
      decision: "approve",
      digest: approval.digest,
      password: MEMBER_PASSWORD,
    });
    await memberDevice.next(approvalWithStatus("approved"));
    expect(daemon.store.shoppingListItems("shared").map((item) => item.text)).toEqual(["Salt"]);
  });

  it("no longer offers the Shopping List's own policy routes", async () => {
    const { dir, memberToken } = await legacyDatabase({ mode: "explicit", ownerExplicit: false });
    const daemon = await startDaemon(dir);
    expect(
      (
        await daemon.request("/auth/shopping-list/standing", memberToken, {
          listId: "shared",
          granted: true,
        })
      ).status,
    ).not.toBe(200);
    const settings = await daemon.request("/auth/shopping-list/settings", daemon.ownerToken);
    expect(settings.body).not.toHaveProperty("agentPolicy");
    const snapshot = await daemon.request("/auth/shopping-list", memberToken);
    expect(snapshot.body).not.toHaveProperty("standingApproval");
    expect(snapshot.body).not.toHaveProperty("standingApprovalAvailable");
  });
});
