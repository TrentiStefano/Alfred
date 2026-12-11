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
  StandingCallsSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  createToolCatalog,
  startDaemonServer,
  type DaemonServer,
  type ToolCatalog,
  type ProfileStore,
} from "../index.ts";

const OWNER_PASSWORD = "example-permissions-owner-password";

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

describe("Approval rules on the Permissions page", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;
  const serverPort = () => server?.port ?? 0;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Start a daemon whose model saves a note on every Profile's first turn, then reports what the
   * Tool did. `toolResults` receives each report.
   */
  async function startDaemon(
    options: {
      beforeStart?: (store: ProfileStore, dataDir: string) => void;
      calls?: number;
      /** The Connectors the daemon installs, by name. */
      connectors?: readonly string[];
      /** Every Tool the daemon registers; built-in Tools only without it. */
      toolCatalog?: ToolCatalog;
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-permissions-"));
    dirs.push(dir);
    const toolResults: string[] = [];
    const told: ((text: string) => void)[] = [];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const responses = [];
    for (let index = 0; index < (options.calls ?? 1); index += 1) {
      const callId = `note-${String(index)}`;
      responses.push(
        fauxAssistantMessage(
          fauxToolCall(
            "alfred_save_note",
            { text: `Note ${String(index)}` },
            {
              id: callId,
            },
          ),
          { stopReason: "toolUse" },
        ),
        (context: AiContext) => {
          const text = toolResultText(context, callId);
          toolResults.push(text);
          for (const resolve of told.splice(0)) resolve(text);
          return fauxAssistantMessage(`Result: ${text}`);
        },
      );
    }
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      {
        enabledConnectors: options.connectors ?? [],
        ...(options.toolCatalog === undefined ? {} : { toolCatalog: options.toolCatalog }),
      },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    options.beforeStart?.(profiles.store, dir);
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
      toolResults,
      /** The next thing an Agent is told about its call. */
      nextToolResult: () =>
        new Promise<string>((resolve) => {
          told.push(resolve);
        }),
      async device(token: string) {
        const client = await connect(port, token);
        clients.push(client);
        await client.next(isSnapshot);
        return client;
      },
      async addMember(username = "example-member") {
        await profiles.store.create(ownerSession.token, username, "a-temporary-member-password");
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
        return { username, token: session.token };
      },
    };
  }

  function saveNote(client: Client, requestId: string): void {
    client.send(
      createSubmitMessage({
        threadId: DEFAULT_MAIN_THREAD_ID,
        requestId,
        text: "Save a note",
      }),
    );
  }

  it("lists every Tool Alfred knows with its label, built-in Risk level and source", async () => {
    const daemon = await startDaemon();

    const response = await daemon.request("/auth/permissions", daemon.ownerToken);

    expect(response.status).toBe(200);
    const { tools } = PermissionsSchema.parse(response.body);
    expect(tools.find((tool) => tool.tool === "alfred_save_note")).toEqual({
      tool: "alfred_save_note",
      label: "Save a note",
      available: true,
      governed: true,
      builtInRisk: "write",
      source: { kind: "module", name: "Notes demo" },
      unclassified: false,
      baseline: null,
      ownerExplicit: false,
      effectiveRisk: "write",
      ownRisk: null,
      profileRisks: [],
      standingAllowed: false,
      standingApproval: false,
      standingUnattended: false,
      standingApprovals: [],
      agents: [{ id: "main", name: "Alfred" }],
    });
    expect(tools.find((tool) => tool.tool === "searxng_web_search")).toMatchObject({
      available: false,
      builtInRisk: "read",
      source: { kind: "connector", name: "SearXNG" },
    });
    expect(tools.map((tool) => tool.tool)).toEqual(
      expect.arrayContaining([
        "alfred_delete_note",
        "shopping_list_find",
        "shopping_list_add_batch",
        "shopping_list_propose_batch",
        "shopping_list_suggest_pin",
      ]),
    );
  });

  it("shows a Connector's Tool as available only while the daemon installs the Connector", async () => {
    const daemon = await startDaemon({ connectors: ["SearXNG"] });

    const { tools } = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    expect(tools.find((tool) => tool.tool === "searxng_web_search")).toMatchObject({
      available: true,
      builtInRisk: "read",
    });
  });

  it("lists a Tool registered while the daemon runs, and drops it when it is removed", async () => {
    const toolCatalog = createToolCatalog();
    const daemon = await startDaemon({ toolCatalog });
    const listed = async () =>
      PermissionsSchema.parse((await daemon.request("/auth/permissions", daemon.ownerToken)).body)
        .tools;

    toolCatalog.setConnectorTools("Example archive", [
      {
        name: "example_delete_document",
        label: "Delete a document",
        activityLabel: "Deleting a document…",
        risk: "destructive",
        source: { kind: "connector", name: "Example archive" },
      },
    ]);
    expect((await listed()).find((tool) => tool.tool === "example_delete_document")).toMatchObject({
      label: "Delete a document",
      available: true,
      governed: true,
      builtInRisk: "destructive",
      source: { kind: "connector", name: "Example archive" },
    });

    toolCatalog.setConnectorTools("Example archive", []);
    expect((await listed()).map((tool) => tool.tool)).not.toContain("example_delete_document");
  });

  it("refuses Owner explicit Approval and Standing Approval for a read Tool, which never asks", async () => {
    const daemon = await startDaemon();
    const rules = "/auth/permissions/rules";
    const readTool = { status: 409, body: { error: "rule_read_tool" } };

    expect(
      await daemon.request(rules, daemon.ownerToken, {
        kind: "owner_explicit",
        tool: "searxng_web_search",
        required: true,
      }),
    ).toEqual(readTool);
    expect(
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "searxng_web_search",
        allowed: true,
      }),
    ).toEqual(readTool);

    // A Tool the Owner lowered to `read` never asks either.
    await daemon.request(rules, daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "read",
    });
    expect(
      await daemon.request(rules, daemon.ownerToken, {
        kind: "owner_explicit",
        tool: "alfred_save_note",
        required: true,
      }),
    ).toEqual(readTool);
    // Turning a rule off is never refused.
    expect(
      (
        await daemon.request(rules, daemon.ownerToken, {
          kind: "standing_allowed",
          tool: "alfred_save_note",
          allowed: false,
        })
      ).status,
    ).toBe(200);
  });

  it("refuses rule changes for Shopping List Tools the rules never route, but still lists them", async () => {
    const daemon = await startDaemon();
    const rules = "/auth/permissions/rules";
    const page = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    const governed = Object.fromEntries(page.tools.map((tool) => [tool.tool, tool.governed]));
    expect(governed).toMatchObject({
      alfred_save_note: true,
      shopping_list_add_batch: true,
      shopping_list_find: false,
      shopping_list_propose_batch: false,
      shopping_list_suggest_pin: false,
    });

    for (const tool of [
      "shopping_list_find",
      "shopping_list_propose_batch",
      "shopping_list_suggest_pin",
    ]) {
      expect(
        await daemon.request(rules, daemon.ownerToken, { kind: "risk_level", tool, risk: "write" }),
      ).toEqual({ status: 409, body: { error: "rule_not_governed" } });
    }
    expect(
      (
        await daemon.request(rules, daemon.ownerToken, {
          kind: "owner_explicit",
          tool: "shopping_list_add_batch",
          required: true,
        })
      ).status,
    ).toBe(200);
  });

  it("refuses a Profile's rule change and shows the page to it read-only", async () => {
    const daemon = await startDaemon();
    const member = await daemon.addMember();

    const refused = await daemon.request("/auth/permissions/rules", member.token, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: true,
    });
    expect(refused).toEqual({ status: 403, body: { error: "rule_owner_only" } });
    const lowered = await daemon.request("/auth/permissions/rules", member.token, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "read",
    });
    expect(lowered).toEqual({ status: 403, body: { error: "rule_owner_only" } });

    const page = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", member.token)).body,
    );
    expect(page.tools.find((tool) => tool.tool === "alfred_save_note")).toMatchObject({
      baseline: null,
      ownerExplicit: false,
    });
    expect(await daemon.request("/auth/permissions", "")).toEqual({
      status: 401,
      body: { error: "unauthorized" },
    });
  });

  it("refuses a change to a Tool Alfred doesn't know, or one that isn't valid", async () => {
    const daemon = await startDaemon();

    expect(
      await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
        kind: "owner_explicit",
        tool: "example_unknown_tool",
        required: true,
      }),
    ).toEqual({ status: 404, body: { error: "rule_unknown_tool" } });
    expect(
      await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
        kind: "risk_level",
        tool: "alfred_save_note",
        risk: "harmless",
      }),
    ).toEqual({ status: 400, body: { error: "invalid_rule_change" } });
  });

  it("routes a Profile's next save by the Owner's rules", async () => {
    const daemon = await startDaemon({ calls: 2 });
    const owner = await daemon.device(daemon.ownerToken);
    const member = await daemon.addMember();
    const memberDevice = await daemon.device(member.token);

    const explicit = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: true,
    });
    expect(explicit.status).toBe(200);
    expect(explicit.body).toMatchObject({
      tool: { tool: "alfred_save_note", ownerExplicit: true },
    });

    saveNote(memberDevice, "req-asks-owner");
    const asked = approvalOf(await owner.next(approvalWithStatus("pending")));
    expect(asked).toMatchObject({ tool: "alfred_save_note", requestedBy: member.username });
    owner.send({
      type: "approval_decision",
      requestId: "req-owner-approves",
      approvalId: asked.id,
      decision: "approve",
      digest: asked.digest,
    });
    expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: false,
    });
    const lowered = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "read",
    });
    expect(lowered.body).toMatchObject({ tool: { baseline: "read", effectiveRisk: "read" } });

    saveNote(memberDevice, "req-runs-unasked");
    expect(await daemon.nextToolResult()).toBe("Saved the note: Note 1");
  });

  it("records every change in the history with its old and new value", async () => {
    const daemon = await startDaemon();
    const change = (body: unknown) =>
      daemon.request("/auth/permissions/rules", daemon.ownerToken, body);

    await change({ kind: "risk_level", tool: "alfred_save_note", risk: "destructive" });
    await change({ kind: "risk_level", tool: "alfred_save_note", risk: "read" });
    await change({ kind: "risk_level", tool: "alfred_save_note", risk: null });
    await change({ kind: "owner_explicit", tool: "alfred_delete_note", required: true });
    await change({ kind: "owner_explicit", tool: "alfred_delete_note", required: true });

    const history = RuleHistorySchema.parse(
      (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
    );
    expect(
      history.changes.map(({ actor, tool, kind, profile, from, to }) => ({
        actor,
        tool,
        kind,
        profile,
        from,
        to,
      })),
    ).toEqual([
      {
        actor: "owner",
        tool: "alfred_save_note",
        kind: "risk_level",
        profile: null,
        from: null,
        to: "destructive",
      },
      {
        actor: "owner",
        tool: "alfred_save_note",
        kind: "risk_level",
        profile: null,
        from: "destructive",
        to: "read",
      },
      {
        actor: "owner",
        tool: "alfred_save_note",
        kind: "risk_level",
        profile: null,
        from: "read",
        to: null,
      },
      {
        actor: "owner",
        tool: "alfred_delete_note",
        kind: "owner_explicit",
        profile: null,
        from: false,
        to: true,
      },
    ]);
    expect(history.changes.every((entry) => !Number.isNaN(Date.parse(entry.at)))).toBe(true);
  });

  it("shows a Profile the changes for every Profile that affect its calls, including Alfred's own", async () => {
    const daemon = await startDaemon({
      beforeStart: (store) => {
        // A migration on start changes a rule as Alfred.
        store.approvals.change("alfred", {
          kind: "owner_explicit",
          tool: "alfred_delete_note",
          required: true,
        });
      },
    });
    const member = await daemon.addMember();
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "destructive",
    });

    const response = await daemon.request("/auth/permissions/history", member.token);

    expect(response.status).toBe(200);
    const { changes } = RuleHistorySchema.parse(response.body);
    expect(
      changes.map(({ actor, tool, kind, profile, from, to }) => [
        actor,
        tool,
        kind,
        profile,
        from,
        to,
      ]),
    ).toEqual([
      [null, "alfred_delete_note", "owner_explicit", null, false, true],
      ["owner", "alfred_save_note", "risk_level", null, null, "destructive"],
    ]);
    expect(await daemon.request("/auth/permissions/history", "")).toEqual({
      status: 401,
      body: { error: "unauthorized" },
    });
  });
  it("keeps the rules of a Tool that is no longer registered and shows it as not available", async () => {
    const daemon = await startDaemon({
      beforeStart: (_store, dataDir) => {
        // A rule saved while Alfred still registered the Tool, in the database it left behind.
        const db = new DatabaseSync(join(dataDir, "profiles.sqlite"));
        db.prepare("INSERT INTO tool_owner_explicit VALUES (?)").run("example_retired_tool");
        db.close();
      },
    });

    const { tools } = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    expect(tools.find((tool) => tool.tool === "example_retired_tool")).toEqual({
      tool: "example_retired_tool",
      label: "example_retired_tool",
      available: false,
      governed: true,
      unclassified: false,
      baseline: null,
      ownerExplicit: true,
      effectiveRisk: "destructive",
      ownRisk: null,
      profileRisks: [],
      standingAllowed: false,
      standingApproval: false,
      standingUnattended: false,
      standingApprovals: [],
      agents: [],
    });
    const reset = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "example_retired_tool",
      required: false,
    });
    expect(reset).toMatchObject({ status: 200, body: { tool: { ownerExplicit: false } } });
  });

  it("leaves a waiting Approval waiting when a rule is loosened", async () => {
    const daemon = await startDaemon();
    const owner = await daemon.device(daemon.ownerToken);
    saveNote(owner, "req-waits");
    const waiting = approvalOf(await owner.next(approvalWithStatus("pending")));

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "read",
    });

    const other = await connect(serverPort(), daemon.ownerToken);
    clients.push(other);
    const snapshot = await other.next(isSnapshot);
    expect(snapshot.type === "snapshot" ? snapshot.thread.approvals : undefined).toEqual([
      expect.objectContaining({ id: waiting.id, status: "pending" }),
    ]);
    expect(daemon.toolResults).toEqual([]);

    owner.send({
      type: "approval_decision",
      requestId: "req-approve-after-loosening",
      approvalId: waiting.id,
      decision: "approve",
      digest: waiting.digest,
    });
    expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");
  });

  it("runs a call the Owner approves after turning Owner explicit Approval off", async () => {
    const daemon = await startDaemon();
    const owner = await daemon.device(daemon.ownerToken);
    const member = await daemon.addMember();
    const phone = await daemon.device(member.token);
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: true,
    });
    saveNote(phone, "req-asks-owner");
    const waiting = approvalOf(await owner.next(approvalWithStatus("pending")));

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: false,
    });
    owner.send({
      type: "approval_decision",
      requestId: "req-owner-approves-after-loosening",
      approvalId: waiting.id,
      decision: "approve",
      digest: waiting.digest,
    });

    expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");
  });

  it("blocks a Profile's approved call once the rules require the Owner", async () => {
    const daemon = await startDaemon();
    const member = await daemon.addMember();
    const phone = await daemon.device(member.token);
    saveNote(phone, "req-asks-member");
    const waiting = approvalOf(await phone.next(approvalWithStatus("pending")));

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: true,
    });
    phone.send({
      type: "approval_decision",
      requestId: "req-member-approves-after-tightening",
      approvalId: waiting.id,
      decision: "approve",
      digest: waiting.digest,
    });

    expect(await daemon.nextToolResult()).toContain("rules for this call changed");
  });

  it("blocks an approved call whose rules became stricter before it ran", async () => {
    const daemon = await startDaemon();
    const owner = await daemon.device(daemon.ownerToken);
    saveNote(owner, "req-tightened");
    const waiting = approvalOf(await owner.next(approvalWithStatus("pending")));

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "destructive",
    });
    owner.send({
      type: "approval_decision",
      requestId: "req-approve-after-tightening",
      approvalId: waiting.id,
      decision: "approve",
      digest: waiting.digest,
    });

    expect(await daemon.nextToolResult()).toContain("rules for this call changed");
    expect(daemon.store.demoNotes.list("owner")).toEqual([]);
  });

  it("sends each rule change live to every open client", async () => {
    const daemon = await startDaemon();
    const ownerLaptop = await daemon.device(daemon.ownerToken);
    const member = await daemon.addMember();
    const memberPhone = await daemon.device(member.token);
    const rulesChanged = (m: DaemonMessage) => m.type === "rules_changed";

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "alfred_save_note",
      required: true,
    });

    const expected = {
      type: "rules_changed",
      change: {
        actor: "owner",
        tool: "alfred_save_note",
        kind: "owner_explicit",
        profile: null,
        from: false,
        to: true,
      },
    };
    expect(await ownerLaptop.next(rulesChanged)).toMatchObject(expected);
    expect(await memberPhone.next(rulesChanged)).toMatchObject(expected);
  });

  it("lets a Profile make a Tool stricter for its own calls and reset it, never below the baseline", async () => {
    const daemon = await startDaemon();
    const ownerLaptop = await daemon.device(daemon.ownerToken);
    const member = await daemon.addMember();
    const change = (body: unknown) => daemon.request("/auth/permissions/rules", member.token, body);

    const raised = await change({
      kind: "profile_risk_level",
      tool: "alfred_save_note",
      risk: "destructive",
    });
    expect(raised).toMatchObject({
      status: 200,
      body: { tool: { ownRisk: "destructive", effectiveRisk: "destructive", baseline: null } },
    });
    expect(await ownerLaptop.next((m) => m.type === "rules_changed")).toMatchObject({
      change: {
        actor: member.username,
        tool: "alfred_save_note",
        kind: "profile_risk_level",
        profile: member.username,
        from: null,
        to: "destructive",
      },
    });

    const ownerView = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    expect(ownerView.tools.find((tool) => tool.tool === "alfred_save_note")).toMatchObject({
      effectiveRisk: "write",
      ownRisk: null,
      profileRisks: [{ profile: member.username, risk: "destructive" }],
    });

    expect(
      await change({ kind: "profile_risk_level", tool: "alfred_save_note", risk: "read" }),
    ).toEqual({ status: 409, body: { error: "rule_below_baseline" } });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "searxng_web_search",
      risk: "write",
    });
    expect(
      await change({ kind: "profile_risk_level", tool: "searxng_web_search", risk: "read" }),
    ).toEqual({ status: 409, body: { error: "rule_below_baseline" } });
    expect(
      await change({ kind: "profile_risk_level", tool: "example_unknown_tool", risk: "write" }),
    ).toEqual({ status: 404, body: { error: "rule_unknown_tool" } });

    const reset = await change({
      kind: "profile_risk_level",
      tool: "alfred_save_note",
      risk: null,
    });
    expect(reset).toMatchObject({
      status: 200,
      body: { tool: { ownRisk: null, effectiveRisk: "write" } },
    });

    const history = RuleHistorySchema.parse(
      (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
    );
    expect(
      history.changes
        .filter((entry) => entry.kind === "profile_risk_level")
        .map(({ actor, tool, profile, from, to }) => ({ actor, tool, profile, from, to })),
    ).toEqual([
      {
        actor: member.username,
        tool: "alfred_save_note",
        profile: member.username,
        from: null,
        to: "destructive",
      },
      {
        actor: member.username,
        tool: "alfred_save_note",
        profile: member.username,
        from: "destructive",
        to: null,
      },
    ]);
  });

  it("shows a Profile's stricter level in its own history and the Owner's, never another Profile's", async () => {
    const daemon = await startDaemon();
    const member = await daemon.addMember();
    const other = await daemon.addMember("example-other-member");
    const raise = (token: string) =>
      daemon.request("/auth/permissions/rules", token, {
        kind: "profile_risk_level",
        tool: "alfred_save_note",
        risk: "destructive",
      });
    await raise(member.token);
    await raise(other.token);

    const levelsIn = async (token: string) =>
      RuleHistorySchema.parse((await daemon.request("/auth/permissions/history", token)).body)
        .changes.filter((entry) => entry.kind === "profile_risk_level")
        .map((entry) => entry.profile);
    expect(await levelsIn(member.token)).toEqual([member.username]);
    expect(await levelsIn(other.token)).toEqual([other.username]);
    expect(await levelsIn(daemon.ownerToken)).toEqual([member.username, other.username]);
  });

  it("asks for the password on a Profile's next save once it made saving destructive, and leaves other Profiles alone", async () => {
    const daemon = await startDaemon({ calls: 2 });
    const owner = await daemon.device(daemon.ownerToken);
    const member = await daemon.addMember();
    const memberPhone = await daemon.device(member.token);
    await daemon.request("/auth/permissions/rules", member.token, {
      kind: "profile_risk_level",
      tool: "alfred_save_note",
      risk: "destructive",
    });

    saveNote(memberPhone, "req-member-save");
    const asked = approvalOf(await memberPhone.next(approvalWithStatus("pending")));
    expect(asked).toMatchObject({ tool: "alfred_save_note", risk: "destructive" });
    const approve = (password?: string) => {
      memberPhone.send({
        type: "approval_decision",
        requestId: password === undefined ? "req-no-password" : "req-with-password",
        approvalId: asked.id,
        decision: "approve",
        digest: asked.digest,
        ...(password === undefined ? {} : { password }),
      });
    };
    approve();
    expect(await memberPhone.next((m) => m.type === "error")).toMatchObject({
      code: "approval_password_required",
    });
    approve("example-member-password");
    expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");

    saveNote(owner, "req-owner-save");
    expect(approvalOf(await owner.next(approvalWithStatus("pending")))).toMatchObject({
      tool: "alfred_save_note",
      risk: "write",
    });
  });

  describe("Standing Approvals", () => {
    const rules = "/auth/permissions/rules";
    const saveNoteRules = (body: unknown) =>
      PermissionsSchema.parse(body).tools.find((tool) => tool.tool === "alfred_save_note");

    it("lets a Profile grant its own where the Owner allows it, and the Owner revoke it", async () => {
      const daemon = await startDaemon({ calls: 3 });
      const member = await daemon.addMember();
      const phone = await daemon.device(member.token);

      expect(
        await daemon.request(rules, daemon.ownerToken, {
          kind: "standing_allowed",
          tool: "alfred_save_note",
          allowed: true,
        }),
      ).toMatchObject({ status: 200, body: { tool: { standingAllowed: true } } });
      expect(
        await daemon.request(rules, member.token, {
          kind: "standing_approval",
          tool: "alfred_save_note",
          granted: true,
        }),
      ).toMatchObject({
        status: 200,
        body: { tool: { standingAllowed: true, standingApproval: true } },
      });
      expect(
        saveNoteRules((await daemon.request("/auth/permissions", daemon.ownerToken)).body),
      ).toMatchObject({ standingApproval: false, standingApprovals: [member.username] });

      saveNote(phone, "req-runs-unasked");
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");

      expect(
        await daemon.request(rules, daemon.ownerToken, {
          kind: "standing_approval",
          tool: "alfred_save_note",
          profile: member.username,
          granted: false,
        }),
      ).toMatchObject({ status: 200, body: { tool: { standingApprovals: [] } } });
      saveNote(phone, "req-asks-after-revoking");
      const asked = approvalOf(await phone.next(approvalWithStatus("pending")));
      expect(asked).toMatchObject({ tool: "alfred_save_note" });
      phone.send({
        type: "approval_decision",
        requestId: "req-member-approves",
        approvalId: asked.id,
        decision: "approve",
        digest: asked.digest,
      });
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 1");

      await daemon.request(rules, member.token, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: true,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: false,
      });
      saveNote(phone, "req-asks-after-switching-off");
      expect(approvalOf(await phone.next(approvalWithStatus("pending")))).toMatchObject({
        tool: "alfred_save_note",
      });
      expect(daemon.toolResults).toHaveLength(2);
    });

    it("keeps a call attributable to the Standing Approval that let it through after revocation", async () => {
      const daemon = await startDaemon();
      const owner = await daemon.device(daemon.ownerToken);
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: true,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: true,
      });
      saveNote(owner, "req-standing");
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: false,
      });

      const history = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
      );
      const grant = history.changes.find(
        (entry) => entry.kind === "standing_approval" && entry.to === true,
      );
      const calls = await daemon.request("/auth/permissions/standing-calls", daemon.ownerToken);
      expect(calls.status).toBe(200);
      expect(StandingCallsSchema.parse(calls.body).calls).toEqual([
        expect.objectContaining({
          tool: "alfred_save_note",
          profile: "owner",
          threadId: DEFAULT_MAIN_THREAD_ID,
          grantChangeId: grant?.id,
        }),
      ]);
    });

    it("shows a Profile only the calls its own Standing Approvals let through", async () => {
      const daemon = await startDaemon();
      const owner = await daemon.device(daemon.ownerToken);
      const member = await daemon.addMember();
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: true,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: true,
      });
      saveNote(owner, "req-owner-standing");
      await daemon.nextToolResult();

      const calls = await daemon.request("/auth/permissions/standing-calls", member.token);
      expect(calls).toEqual({ status: 200, body: { calls: [] } });
    });

    it("refuses Standing Approval changes the rules don't allow, with a clear code", async () => {
      const daemon = await startDaemon();
      const member = await daemon.addMember();
      const grant = (token: string, body: Record<string, unknown>) =>
        daemon.request(rules, token, { kind: "standing_approval", granted: true, ...body });

      expect(await grant(member.token, { tool: "alfred_save_note" })).toEqual({
        status: 403,
        body: { error: "rule_not_allowed" },
      });
      expect(
        await daemon.request(rules, member.token, {
          kind: "standing_allowed",
          tool: "alfred_save_note",
          allowed: true,
        }),
      ).toEqual({ status: 403, body: { error: "rule_owner_only" } });

      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: true,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_delete_note",
        allowed: true,
      });
      expect(
        await grant(daemon.ownerToken, { tool: "alfred_save_note", profile: member.username }),
      ).toEqual({ status: 403, body: { error: "rule_not_allowed" } });
      expect(await grant(member.token, { tool: "alfred_delete_note" })).toEqual({
        status: 409,
        body: { error: "rule_destructive_standing" },
      });
      expect(
        await daemon.request(rules, member.token, {
          kind: "standing_approval",
          tool: "alfred_save_note",
          profile: "owner",
          granted: false,
        }),
      ).toEqual({ status: 403, body: { error: "rule_owner_only" } });
      expect(
        await grant(daemon.ownerToken, { tool: "alfred_save_note", profile: "example-nobody" }),
      ).toEqual({ status: 400, body: { error: "invalid_rule_change" } });

      await daemon.request(rules, daemon.ownerToken, {
        kind: "risk_level",
        tool: "alfred_save_note",
        risk: "destructive",
      });
      expect(await grant(member.token, { tool: "alfred_save_note" })).toEqual({
        status: 409,
        body: { error: "rule_destructive_standing" },
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "risk_level",
        tool: "alfred_save_note",
        risk: "read",
      });
      expect(await grant(member.token, { tool: "alfred_save_note" })).toEqual({
        status: 409,
        body: { error: "rule_read_tool" },
      });
    });

    it("records each Standing Approval change in the history and sends it live", async () => {
      const daemon = await startDaemon();
      const member = await daemon.addMember();
      const ownerLaptop = await daemon.device(daemon.ownerToken);
      const memberPhone = await daemon.device(member.token);
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: true,
      });
      await daemon.request(rules, member.token, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: true,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        profile: member.username,
        granted: false,
      });

      const history = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
      );
      expect(
        history.changes.map(({ actor, kind, profile, from, to }) => ({
          actor,
          kind,
          profile,
          from,
          to,
        })),
      ).toEqual([
        { actor: "owner", kind: "standing_allowed", profile: null, from: false, to: true },
        {
          actor: member.username,
          kind: "standing_approval",
          profile: member.username,
          from: false,
          to: true,
        },
        {
          actor: "owner",
          kind: "standing_approval",
          profile: member.username,
          from: true,
          to: false,
        },
      ]);
      const memberHistory = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", member.token)).body,
      );
      expect(memberHistory.changes.map(({ actor, kind, to }) => ({ actor, kind, to }))).toEqual([
        { actor: "owner", kind: "standing_allowed", to: true },
        { actor: member.username, kind: "standing_approval", to: true },
        { actor: "owner", kind: "standing_approval", to: false },
      ]);
      const granted = {
        type: "rules_changed",
        change: { kind: "standing_approval", profile: member.username, to: true },
      };
      const standingChange = (m: DaemonMessage) =>
        m.type === "rules_changed" && m.change.kind === "standing_approval";
      expect(await memberPhone.next(standingChange)).toMatchObject(granted);
      expect(await ownerLaptop.next(standingChange)).toMatchObject(granted);
    });
  });

  describe("Approve and allow from now on", () => {
    const rules = "/auth/permissions/rules";
    const allowSaving = (daemon: Awaited<ReturnType<typeof startDaemon>>) =>
      daemon.request(rules, daemon.ownerToken, {
        kind: "standing_allowed",
        tool: "alfred_save_note",
        allowed: true,
      });
    const approveAndAllow = (client: Client, requestId: string, approval: Approval) => {
      client.send({
        type: "approval_decision",
        requestId,
        approvalId: approval.id,
        decision: "approve",
        digest: approval.digest,
        allowFromNowOn: true,
      });
    };

    it("runs the call, grants the Standing Approval and lets the next save run unasked", async () => {
      const daemon = await startDaemon({ calls: 2 });
      const member = await daemon.addMember();
      const phone = await daemon.device(member.token);
      await allowSaving(daemon);

      saveNote(phone, "req-asks");
      const asked = approvalOf(await phone.next(approvalWithStatus("pending")));
      approveAndAllow(phone, "req-approve-and-allow", asked);
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");
      expect(approvalOf(await phone.next(approvalWithStatus("approved")))).toMatchObject({
        id: asked.id,
      });

      saveNote(phone, "req-runs-unasked");
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 1");

      const page = PermissionsSchema.parse(
        (await daemon.request("/auth/permissions", member.token)).body,
      );
      expect(page.tools.find((tool) => tool.tool === "alfred_save_note")).toMatchObject({
        standingApproval: true,
      });
      const history = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
      );
      expect(history.changes.at(-1)).toMatchObject({
        actor: member.username,
        kind: "standing_approval",
        profile: member.username,
        from: false,
        to: true,
      });
    });

    it("refuses without approving when the rules don't allow it, and the call keeps waiting", async () => {
      const daemon = await startDaemon({ calls: 3 });
      const owner = await daemon.device(daemon.ownerToken);
      const member = await daemon.addMember();
      const phone = await daemon.device(member.token);
      const refused = (requestId: string) => (m: DaemonMessage) =>
        m.type === "error" && m.requestId === requestId;
      const standingUnavailable = {
        type: "error",
        code: "approval_standing_unavailable",
      };

      // The Owner hasn't allowed Standing Approval for the Tool.
      saveNote(phone, "req-switch-off");
      const switchedOff = approvalOf(await phone.next(approvalWithStatus("pending")));
      approveAndAllow(phone, "req-allow-switch-off", switchedOff);
      expect(await phone.next(refused("req-allow-switch-off"))).toMatchObject(standingUnavailable);
      phone.send({
        type: "approval_decision",
        requestId: "req-reject-allow",
        approvalId: switchedOff.id,
        decision: "reject",
        digest: switchedOff.digest,
        allowFromNowOn: true,
      });
      expect(await phone.next(refused("req-reject-allow"))).toMatchObject(standingUnavailable);
      phone.send({
        type: "approval_decision",
        requestId: "req-plain-approve",
        approvalId: switchedOff.id,
        decision: "approve",
        digest: switchedOff.digest,
      });
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 0");

      // A `destructive` call: no Standing Approval covers it.
      await allowSaving(daemon);
      await daemon.request(rules, daemon.ownerToken, {
        kind: "risk_level",
        tool: "alfred_save_note",
        risk: "destructive",
      });
      saveNote(phone, "req-destructive");
      const destructive = approvalOf(await phone.next(approvalWithStatus("pending")));
      expect(destructive.risk).toBe("destructive");
      phone.send({
        type: "approval_decision",
        requestId: "req-allow-destructive",
        approvalId: destructive.id,
        decision: "approve",
        digest: destructive.digest,
        password: "example-member-password",
        allowFromNowOn: true,
      });
      expect(await phone.next(refused("req-allow-destructive"))).toMatchObject(standingUnavailable);
      phone.send({
        type: "approval_decision",
        requestId: "req-reject-destructive",
        approvalId: destructive.id,
        decision: "reject",
        digest: destructive.digest,
      });
      await daemon.nextToolResult();

      // An Approval routed to the Owner: consent stays with the Profile whose Agent acts.
      await daemon.request(rules, daemon.ownerToken, {
        kind: "risk_level",
        tool: "alfred_save_note",
        risk: null,
      });
      await daemon.request(rules, daemon.ownerToken, {
        kind: "owner_explicit",
        tool: "alfred_save_note",
        required: true,
      });
      saveNote(phone, "req-routed");
      const routed = approvalOf(await owner.next(approvalWithStatus("pending")));
      expect(routed.requestedBy).toBe(member.username);
      approveAndAllow(owner, "req-allow-routed", routed);
      expect(await owner.next(refused("req-allow-routed"))).toMatchObject(standingUnavailable);
      owner.send({
        type: "approval_decision",
        requestId: "req-owner-approves",
        approvalId: routed.id,
        decision: "approve",
        digest: routed.digest,
      });
      expect(await daemon.nextToolResult()).toBe("Saved the note: Note 2");

      const history = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
      );
      expect(history.changes.filter((entry) => entry.kind === "standing_approval")).toEqual([]);
    });

    it("refuses it on the Owner's own call while Owner explicit Approval is on", async () => {
      const daemon = await startDaemon();
      const owner = await daemon.device(daemon.ownerToken);
      await allowSaving(daemon);
      await daemon.request(rules, daemon.ownerToken, {
        kind: "owner_explicit",
        tool: "alfred_save_note",
        required: true,
      });

      saveNote(owner, "req-owner-explicit");
      const asked = approvalOf(await owner.next(approvalWithStatus("pending")));
      approveAndAllow(owner, "req-owner-allow", asked);

      expect(
        await owner.next((m) => m.type === "error" && m.requestId === "req-owner-allow"),
      ).toMatchObject({ type: "error", code: "approval_standing_unavailable" });
      const page = PermissionsSchema.parse(
        (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
      );
      expect(page.tools.find((tool) => tool.tool === "alfred_save_note")).toMatchObject({
        standingApproval: false,
      });
    });

    it("records Standing Approval for unattended runs in rule history and resets it on revoke", async () => {
      const daemon = await startDaemon();
      await allowSaving(daemon);

      const withoutStanding = await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_unattended",
        tool: "alfred_save_note",
        allowed: true,
      });
      expect(withoutStanding.status).toBe(403);

      const granted = await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: true,
      });
      expect(granted).toMatchObject({
        status: 200,
        body: { tool: { standingApproval: true, standingUnattended: false } },
      });

      const enabled = await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_unattended",
        tool: "alfred_save_note",
        allowed: true,
      });
      expect(enabled).toMatchObject({
        status: 200,
        body: { tool: { standingApproval: true, standingUnattended: true } },
      });

      const revoked = await daemon.request(rules, daemon.ownerToken, {
        kind: "standing_approval",
        tool: "alfred_save_note",
        granted: false,
      });
      expect(revoked).toMatchObject({
        status: 200,
        body: { tool: { standingApproval: false, standingUnattended: false } },
      });

      const history = RuleHistorySchema.parse(
        (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
      );
      expect(history.changes.filter((entry) => entry.kind === "standing_unattended")).toMatchObject(
        [{ tool: "alfred_save_note", kind: "standing_unattended", from: false, to: true }],
      );
    });
  });
});
