import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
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
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  openProfiles,
  startDaemonServer,
  type ConnectorClock,
  type DaemonServer,
  type ProfileStore,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer, type FakeMcpTool } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-preferences-owner-password";
const MEMBER_PASSWORD = "example-preferences-member-password";
const TOKEN = "example-home-token-0123456789";

const MCP_TOOLS: FakeMcpTool[] = [
  {
    name: "turn_on",
    title: "Turn on device",
    description: "Turn on a smart home entity.",
    inputSchema: {
      type: "object",
      properties: {
        entity_id: { type: "string" },
        brightness: { type: "number" },
        transition: { type: "number" },
      },
      required: ["entity_id"],
    },
  },
  {
    name: "delete_item",
    title: "Delete item",
    description: "Delete a device or document permanently.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
];

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string, threadId?: string): Promise<Client> {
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
      waiters.splice(index, 1)[0]?.resolve(message);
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
  ws.send(
    JSON.stringify({
      ...createHelloMessage(),
      sessionToken: token,
      ...(threadId === undefined ? {} : { threadId }),
    }),
  );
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

function manualClock(initial = Date.UTC(2026, 11, 1, 10, 0, 0)): ConnectorClock & {
  advance(ms: number): void;
} {
  let now = initial;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
      }
      now = target;
    },
  };
}

describe("Individual action Approval preferences", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  const fakes: FakeMcpServer[] = [];
  const closers: (() => Promise<void>)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    clients.length = 0;
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function setupHarness(options: {
    dir?: string;
    fresh?: boolean;
    clock?: ConnectorClock;
    calls?: { tool: string; args: Record<string, unknown> }[];
    subagent?: { profileId: string; id: string; name: string };
    beforeStart?: (store: ProfileStore) => void;
    existingMcp?: FakeMcpServer;
  }) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), "alfred-apref-"));
    if (!dirs.includes(dir)) dirs.push(dir);
    const mcp =
      options.existingMcp ?? (await startFakeMcpServer({ tools: MCP_TOOLS, token: TOKEN }));
    if (!fakes.includes(mcp)) fakes.push(mcp);

    if (options.fresh !== false) {
      mkdirSync(join(dir, "secrets"), { recursive: true });
      const secrets = openFileSecretStore(join(dir, "secrets"));
      secrets.write("home.token", TOKEN);
      writeFileSync(
        join(dir, "connectors.yaml"),
        [
          "connectors:",
          "  - id: home",
          "    name: Home",
          `    url: ${mcp.url}`,
          "    secret: home.token",
          "    profiles:",
          "      - owner",
          "      - example-member",
          "",
        ].join("\n"),
      );
      if (options.subagent !== undefined) {
        const subDir =
          options.subagent.profileId === "owner"
            ? join(dir, "agents")
            : join(dir, "profiles", options.subagent.profileId, "agents");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          join(subDir, `${options.subagent.id}.md`),
          [
            "---",
            `name: ${options.subagent.name}`,
            "description: Dedicated assistant.",
            "modules: [demo-notes]",
            "connectors: [home]",
            "---",
            "Help with home actions.",
            "",
          ].join("\n"),
        );
      }
    }

    const secrets = openFileSecretStore(join(dir, "secrets"));
    const catalog = createToolCatalog();
    const connectors = createRemoteConnectors({
      configPath: join(dir, "connectors.yaml"),
      secrets,
      catalog,
    });
    closers.push(() => connectors.close());
    await connectors.start();

    const toolResults: string[] = [];
    let resultCursor = 0;
    const told: (() => void)[] = [];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const responses: FauxResponseStep[] = [];
    for (const [index, call] of (options.calls ?? []).entries()) {
      const callId = `call-${String(index)}`;
      responses.push(
        fauxAssistantMessage(fauxToolCall(call.tool, call.args as never, { id: callId }), {
          stopReason: "toolUse",
        }),
        (context: AiContext) => {
          const text = toolResultText(context, callId);
          toolResults.push(text);
          for (const notify of told.splice(0)) notify();
          return fauxAssistantMessage(`Done: ${text}`);
        },
      );
    }
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);

    const clock = options.clock;
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
          followUps: {
            store: store.followUps,
            profileId,
            ...(clock === undefined ? {} : { now: () => clock.now() }),
          },
        }),
      {
        toolCatalog: catalog,
        remoteConnectors: connectors,
        ...(clock === undefined ? {} : { now: () => clock.now(), triggers: { clock } }),
      },
    );
    if (options.fresh !== false) {
      await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    }
    options.beforeStart?.(profiles.store);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;

    const signIn = async (username: string, password: string) =>
      ProfileSessionSchema.parse(
        await (
          await fetch(`${origin}/auth/sign-in`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username, password }),
          })
        ).json(),
      );

    const ownerSession = await signIn("owner", OWNER_PASSWORD);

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

    async function addMember(username = "example-member") {
      await profiles.store.create(ownerSession.token, username, "a-temporary-password");
      const temp = await signIn(username, "a-temporary-password");
      const final = ProfileSessionSchema.parse(
        await (
          await fetch(`${origin}/auth/password`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${temp.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ password: MEMBER_PASSWORD }),
          })
        ).json(),
      );
      return { username, token: final.token };
    }

    async function device(token: string, threadId?: string) {
      const client = await connect(port, token, threadId);
      clients.push(client);
      await client.next(isSnapshot);
      return client;
    }

    async function stop() {
      for (const client of clients.splice(0)) client.close();
      await server?.close();
      server = undefined;
      for (const close of closers.splice(0)) await close();
    }

    return {
      dir,
      mcp,
      profiles,
      store: profiles.store,
      ownerToken: ownerSession.token,
      request,
      addMember,
      signIn,
      device,
      stop,
      toolResults,
      nextToolResult: () => {
        if (resultCursor < toolResults.length) {
          const value = toolResults[resultCursor] ?? "";
          resultCursor += 1;
          return Promise.resolve(value);
        }
        return new Promise<string>((resolve) => {
          told.push(() => {
            const value = toolResults[resultCursor] ?? "";
            resultCursor += 1;
            resolve(value);
          });
        });
      },
    };
  }

  function submit(client: Client, requestId: string, threadId = DEFAULT_MAIN_THREAD_ID) {
    client.send(createSubmitMessage({ threadId, requestId, text: "Run action" }));
  }

  it("scopes Approve and remember tightly to target, material conditions, Agent and Profile without lowering Risk level", async () => {
    const daemon = await setupHarness({
      subagent: { profileId: "owner", id: "home-helper", name: "Home Helper" },
      calls: [
        // 1: Initial call on light.kitchen brightness 80 -> Approve and remember
        { tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 80 } },
        // 2: Same target & conditions (different key order) -> runs unasked
        { tool: "home_turn_on", args: { brightness: 80, entity_id: "light.kitchen" } },
        // 3: Non-matching target -> asks!
        { tool: "home_turn_on", args: { entity_id: "light.bedroom", brightness: 80 } },
        // 4: Non-matching material condition -> asks!
        { tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 20 } },
        // 5: Extra unapproved argument -> asks (never silently widens)!
        {
          tool: "home_turn_on",
          args: { entity_id: "light.kitchen", brightness: 80, transition: 5 },
        },
        // 6: Same tool/target/conditions on Subagent -> asks (scoped to Main Agent)!
        { tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 80 } },
      ],
    });

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });

    const ownerMain = await daemon.device(daemon.ownerToken);

    // 1. Initial call asks and reports effective rule + scope
    submit(ownerMain, "req-1");
    const first = approvalOf(await ownerMain.next(approvalWithStatus("pending")));
    expect(first.risk).toBe("write");
    expect(first.policy).toMatchObject({
      effectiveRule: { effect: "ask", risk: "write", source: "owner_baseline" },
      defaultRule: { effect: "ask", risk: "write", source: "owner_baseline" },
      preference: null,
      canRemember: true,
      canAlwaysAsk: true,
      scope: {
        agentId: "main",
        agentName: "Alfred",
        source: { kind: "connector", name: "Home" },
        tool: "home_turn_on",
        target: { key: "entity_id", value: "light.kitchen" },
        conditions: { brightness: 80 },
      },
    });

    ownerMain.send({
      type: "approval_decision",
      requestId: "req-dec-1",
      approvalId: first.id,
      decision: "approve",
      digest: first.digest,
      preference: { choice: "remember" },
    });
    const resolved1 = approvalOf(await ownerMain.next(approvalWithStatus("approved")));
    expect(resolved1.policy?.preference).toBe("remember");
    expect(resolved1.policy?.effectiveRule).toMatchObject({
      effect: "allow",
      risk: "write",
      source: "scoped_standing",
    });
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(1);

    // Risk level was NOT lowered to silence future prompts
    const perms = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    const turnOnTool = perms.tools.find((t) => t.tool === "home_turn_on");
    expect(turnOnTool).toMatchObject({
      baseline: "write",
      effectiveRisk: "write",
      standingApproval: false,
    });
    expect(perms.preferences).toHaveLength(1);
    expect(perms.preferences?.[0]).toMatchObject({
      mode: "remember",
      unattended: false,
      scope: {
        agentId: "main",
        tool: "home_turn_on",
        target: { key: "entity_id", value: "light.kitchen" },
        conditions: { brightness: 80 },
      },
      effectiveRule: { effect: "allow", risk: "write", source: "scoped_standing" },
      defaultRule: { effect: "ask", risk: "write", source: "owner_baseline" },
    });

    // 2. Identical target & conditions runs unasked
    submit(ownerMain, "req-2");
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(2);

    // 3. Non-matching target MUST ask
    submit(ownerMain, "req-3");
    const nonMatchTarget = approvalOf(await ownerMain.next(approvalWithStatus("pending")));
    expect(nonMatchTarget.arguments).toEqual({ entity_id: "light.bedroom", brightness: 80 });
    ownerMain.send({
      type: "approval_decision",
      requestId: "req-dec-3",
      approvalId: nonMatchTarget.id,
      decision: "reject",
      digest: nonMatchTarget.digest,
    });
    await daemon.nextToolResult();

    // 4. Non-matching material condition MUST ask
    submit(ownerMain, "req-4");
    const nonMatchCond = approvalOf(await ownerMain.next(approvalWithStatus("pending")));
    expect(nonMatchCond.arguments).toEqual({ entity_id: "light.kitchen", brightness: 20 });
    ownerMain.send({
      type: "approval_decision",
      requestId: "req-dec-4",
      approvalId: nonMatchCond.id,
      decision: "reject",
      digest: nonMatchCond.digest,
    });
    await daemon.nextToolResult();

    // 5. Extra unapproved argument MUST ask
    submit(ownerMain, "req-5");
    const extraArg = approvalOf(await ownerMain.next(approvalWithStatus("pending")));
    expect(extraArg.arguments).toEqual({
      entity_id: "light.kitchen",
      brightness: 80,
      transition: 5,
    });
    ownerMain.send({
      type: "approval_decision",
      requestId: "req-dec-5",
      approvalId: extraArg.id,
      decision: "reject",
      digest: extraArg.digest,
    });
    await daemon.nextToolResult();

    // 6. Subagent with exact same tool/target/conditions MUST ask (different Agent)
    const ownerSub = await daemon.device(daemon.ownerToken, "direct:home-helper");
    submit(ownerSub, "req-6", "direct:home-helper");
    const subApproval = approvalOf(
      await ownerSub.next(
        (m) =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending" &&
          m.event.approval.agentId === "home-helper",
      ),
    );
    expect(subApproval.agentId).toBe("home-helper");
    ownerSub.send({
      type: "approval_decision",
      requestId: "req-dec-6",
      approvalId: subApproval.id,
      decision: "reject",
      digest: subApproval.digest,
    });
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(2);
  });

  it("never remembers destructive calls and respects Owner controls and stricter Profile choices", async () => {
    const daemon = await setupHarness({
      calls: [
        { tool: "home_delete_item", args: { id: "item-1" } },
        { tool: "home_turn_on", args: { entity_id: "light.hall", brightness: 50 } },
        { tool: "home_turn_on", args: { entity_id: "light.hall", brightness: 50 } },
      ],
    });
    const member = await daemon.addMember("example-member");
    const memberWs = await daemon.device(member.token);
    const ownerWs = await daemon.device(daemon.ownerToken);

    // Enable standingAllowed for both tools, set turn_on to write
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_delete_item",
      allowed: true,
    });

    // 1. Destructive call: canRemember is false and attempting remember refuses atomically
    submit(memberWs, "req-del");
    const delApproval = approvalOf(await memberWs.next(approvalWithStatus("pending")));
    expect(delApproval.risk).toBe("destructive");
    expect(delApproval.policy?.canRemember).toBe(false);
    expect(delApproval.policy?.rememberUnavailableReason).toContain("Destructive");

    memberWs.send({
      type: "approval_decision",
      requestId: "req-del-remember",
      approvalId: delApproval.id,
      decision: "approve",
      digest: delApproval.digest,
      password: MEMBER_PASSWORD,
      preference: { choice: "remember" },
    });
    expect(
      await memberWs.next((m) => m.type === "error" && m.requestId === "req-del-remember"),
    ).toMatchObject({ code: "approval_standing_unavailable" });
    expect(daemon.mcp.calls).toHaveLength(0);

    // One-time password approval succeeds without remembering
    memberWs.send({
      type: "approval_decision",
      requestId: "req-del-once",
      approvalId: delApproval.id,
      decision: "approve",
      digest: delApproval.digest,
      password: MEMBER_PASSWORD,
    });
    await memberWs.next(approvalWithStatus("approved"));
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(1);

    // 2. Member raises home_turn_on to destructive for itself -> canRemember becomes false, source = profile_risk
    await daemon.request("/auth/permissions/rules", member.token, {
      kind: "profile_risk_level",
      tool: "home_turn_on",
      risk: "destructive",
    });
    submit(memberWs, "req-raised");
    const raisedApproval = approvalOf(await memberWs.next(approvalWithStatus("pending")));
    expect(raisedApproval.risk).toBe("destructive");
    expect(raisedApproval.policy?.effectiveRule).toMatchObject({
      effect: "ask",
      risk: "destructive",
      source: "profile_risk",
      passwordRequired: true,
    });
    expect(raisedApproval.policy?.canRemember).toBe(false);
    memberWs.send({
      type: "approval_decision",
      requestId: "req-raised-reject",
      approvalId: raisedApproval.id,
      decision: "reject",
      digest: raisedApproval.digest,
    });
    await daemon.nextToolResult();

    // 3. Reset member's own risk and turn on ownerExplicit -> Approval routes to Owner, cannot be remembered
    await daemon.request("/auth/permissions/rules", member.token, {
      kind: "profile_risk_level",
      tool: "home_turn_on",
      risk: null,
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "owner_explicit",
      tool: "home_turn_on",
      required: true,
    });
    submit(memberWs, "req-routed");
    const routed = approvalOf(await ownerWs.next(approvalWithStatus("pending")));
    expect(routed.requestedBy).toBe("example-member");
    expect(routed.policy?.effectiveRule).toMatchObject({
      effect: "ask_owner",
      risk: "write",
      source: "owner_explicit",
    });
    expect(routed.policy?.canRemember).toBe(false);
    expect(routed.policy?.canAlwaysAsk).toBe(false);

    ownerWs.send({
      type: "approval_decision",
      requestId: "req-routed-remember",
      approvalId: routed.id,
      decision: "approve",
      digest: routed.digest,
      preference: { choice: "remember" },
    });
    expect(
      await ownerWs.next((m) => m.type === "error" && m.requestId === "req-routed-remember"),
    ).toMatchObject({ code: "approval_standing_unavailable" });

    ownerWs.send({
      type: "approval_decision",
      requestId: "req-routed-ok",
      approvalId: routed.id,
      decision: "approve",
      digest: routed.digest,
    });
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(2);
  });

  it("enforces expiry and explicit unattended flag for Triggers and Follow-ups", async () => {
    const clock = manualClock();
    const daemon = await setupHarness({
      clock,
      calls: [
        // 1: Interactive -> Approve and remember with 1 hour expiry (unattended=false default)
        { tool: "home_turn_on", args: { entity_id: "light.porch", brightness: 100 } },
        // 2: Unattended Follow-up before expiry -> MUST ask because unattended=false!
        { tool: "home_turn_on", args: { entity_id: "light.porch", brightness: 100 } },
        // 3: Unattended Follow-up after explicit opt-in & before expiry -> runs unasked!
        { tool: "home_turn_on", args: { entity_id: "light.porch", brightness: 100 } },
        // 4: Interactive after expiry -> MUST ask again!
        { tool: "home_turn_on", args: { entity_id: "light.porch", brightness: 100 } },
      ],
    });

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });

    const ownerWs = await daemon.device(daemon.ownerToken);
    submit(ownerWs, "req-init");
    const initApproval = approvalOf(await ownerWs.next(approvalWithStatus("pending")));

    // Reject past expiry atomically
    const pastIso = new Date(clock.now() - 1000).toISOString();
    ownerWs.send({
      type: "approval_decision",
      requestId: "req-past-exp",
      approvalId: initApproval.id,
      decision: "approve",
      digest: initApproval.digest,
      preference: { choice: "remember", expiresAt: pastIso },
    });
    expect(
      await ownerWs.next((m) => m.type === "error" && m.requestId === "req-past-exp"),
    ).toMatchObject({ code: "approval_standing_unavailable" });

    // Approve and remember with 1 hour expiry (unattended omitted -> false)
    const expiryIso = new Date(clock.now() + 60 * 60 * 1000).toISOString();
    ownerWs.send({
      type: "approval_decision",
      requestId: "req-exp-ok",
      approvalId: initApproval.id,
      decision: "approve",
      digest: initApproval.digest,
      preference: { choice: "remember", expiresAt: expiryIso },
    });
    await ownerWs.next(approvalWithStatus("approved"));
    await daemon.nextToolResult();

    const perms1 = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    const prefId = perms1.preferences?.[0]?.id;
    expect(prefId).toBeDefined();
    expect(perms1.preferences?.[0]).toMatchObject({
      unattended: false,
      expired: false,
      expiresAt: expiryIso,
    });

    // Unattended Follow-up run MUST ask when unattended is false
    const runtime = await daemon.profiles.runtimeFor("owner", "main");
    if (runtime.runFollowUp === undefined) throw new Error("expected runFollowUp");
    const followUp1 = await runtime.runFollowUp({
      threadId: DEFAULT_MAIN_THREAD_ID,
      requestId: "followup:fu-1",
      note: "Turn on porch",
    });
    const fuApproval = approvalOf(await ownerWs.next(approvalWithStatus("pending")));
    ownerWs.send({
      type: "approval_decision",
      requestId: "req-fu-1",
      approvalId: fuApproval.id,
      decision: "approve",
      digest: fuApproval.digest,
    });
    await daemon.nextToolResult();
    await followUp1.settled;

    // Explicitly opt-in unattended via HTTP
    const optIn = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "action_preference_unattended",
      tool: "home_turn_on",
      preferenceId: prefId,
      allowed: true,
    });
    expect(optIn.status).toBe(200);

    // Unattended Follow-up run now succeeds unasked
    const followUp2 = await runtime.runFollowUp({
      threadId: DEFAULT_MAIN_THREAD_ID,
      requestId: "followup:fu-2",
      note: "Turn on porch again",
    });
    await daemon.nextToolResult();
    await followUp2.settled;
    expect(daemon.mcp.calls).toHaveLength(3);

    // Advance clock past expiry -> marked expired and next interactive call asks
    clock.advance(2 * 60 * 60 * 1000);
    const permsExpired = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    expect(permsExpired.preferences?.[0]?.expired).toBe(true);
    expect(permsExpired.preferences?.[0]?.effectiveRule).toMatchObject({
      effect: "ask",
      source: "owner_baseline",
    });

    submit(ownerWs, "req-after-exp");
    const afterExp = approvalOf(await ownerWs.next(approvalWithStatus("pending")));
    ownerWs.send({
      type: "approval_decision",
      requestId: "req-after-exp-ok",
      approvalId: afterExp.id,
      decision: "reject",
      digest: afterExp.digest,
    });
    await daemon.nextToolResult();
  });

  it("handles Always ask overriding broader Standing Approval and Use default preview/fallback", async () => {
    const daemon = await setupHarness({
      calls: [
        // 1: light.desk under Always ask -> asks even with broader Standing Approval!
        { tool: "home_turn_on", args: { entity_id: "light.desk", brightness: 70 } },
        // 2: light.sofa with no Always ask -> runs unasked via broader Standing Approval!
        { tool: "home_turn_on", args: { entity_id: "light.sofa", brightness: 70 } },
        // 3: light.desk after Use default -> now runs unasked via broader Standing Approval!
        { tool: "home_turn_on", args: { entity_id: "light.desk", brightness: 70 } },
      ],
    });

    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });
    // Grant broader tool-wide Standing Approval
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_approval",
      tool: "home_turn_on",
      granted: true,
    });
    // Set Always ask specifically for light.desk
    const setAlwaysAsk = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "action_preference",
      tool: "home_turn_on",
      agentId: "main",
      target: { key: "entity_id", value: "light.desk" },
      conditions: { brightness: 70 },
      choice: "always_ask",
    });
    expect(setAlwaysAsk.status).toBe(200);
    expect((setAlwaysAsk.body as { preferences: unknown[] }).preferences[0]).toMatchObject({
      mode: "always_ask",
      effectiveRule: { effect: "ask", risk: "write", source: "always_ask" },
      defaultRule: { effect: "allow", risk: "write", source: "broader_standing" },
    });

    const ownerWs = await daemon.device(daemon.ownerToken);

    // 1. light.desk asks because Always ask overrides broader Standing Approval;
    //    preview shows defaultRule = broader_standing.
    submit(ownerWs, "req-desk-1");
    const deskApproval = approvalOf(await ownerWs.next(approvalWithStatus("pending")));
    expect(deskApproval.policy).toMatchObject({
      preference: "always_ask",
      effectiveRule: { effect: "ask", risk: "write", source: "always_ask" },
      defaultRule: { effect: "allow", risk: "write", source: "broader_standing" },
    });

    // Approve once + Use default atomically: runs once with no extra confirmation AND resets preference
    ownerWs.send({
      type: "approval_decision",
      requestId: "req-desk-reset",
      approvalId: deskApproval.id,
      decision: "approve",
      digest: deskApproval.digest,
      preference: { choice: "use_default" },
    });
    const resolved = approvalOf(await ownerWs.next(approvalWithStatus("approved")));
    expect(resolved.policy?.preference).toBeNull();
    expect(resolved.policy?.effectiveRule).toMatchObject({
      effect: "allow",
      source: "broader_standing",
    });
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(1);

    // 2. light.sofa runs unasked via broader Standing Approval
    submit(ownerWs, "req-sofa");
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(2);

    // 3. light.desk now runs unasked via broader Standing Approval after Use default
    submit(ownerWs, "req-desk-2");
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(3);
  });

  it("commits combined decision + preference atomically under races and invalid combinations", async () => {
    const daemon = await setupHarness({
      calls: [
        { tool: "home_turn_on", args: { entity_id: "light.office", brightness: 90 } },
        { tool: "home_turn_on", args: { entity_id: "light.study", brightness: 60 } },
      ],
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });

    const dev1 = await daemon.device(daemon.ownerToken);
    const dev2 = await daemon.device(daemon.ownerToken);

    // 1. Reject + remember refuses atomically, leaving Approval pending and saving nothing
    submit(dev1, "req-office");
    const office = approvalOf(await dev1.next(approvalWithStatus("pending")));
    dev1.send({
      type: "approval_decision",
      requestId: "req-bad-combo",
      approvalId: office.id,
      decision: "reject",
      digest: office.digest,
      preference: { choice: "remember" },
    });
    expect(
      await dev1.next((m) => m.type === "error" && m.requestId === "req-bad-combo"),
    ).toMatchObject({ code: "approval_standing_unavailable" });

    // Race two concurrent answers from dev1 and dev2 -> first wins once, second gets approval_unavailable
    dev1.send({
      type: "approval_decision",
      requestId: "req-race-1",
      approvalId: office.id,
      decision: "approve",
      digest: office.digest,
      preference: { choice: "remember" },
    });
    dev2.send({
      type: "approval_decision",
      requestId: "req-race-2",
      approvalId: office.id,
      decision: "approve",
      digest: office.digest,
      preference: { choice: "remember" },
    });
    await dev1.next(approvalWithStatus("approved"));
    await dev2.next(approvalWithStatus("approved"));
    const raceError = await Promise.race([
      dev1.next((m) => m.type === "error" && m.requestId === "req-race-1"),
      dev2.next((m) => m.type === "error" && m.requestId === "req-race-2"),
    ]);
    expect(raceError).toMatchObject({ code: "approval_unavailable" });
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(1);
    const raceHistory = RuleHistorySchema.parse(
      (await daemon.request("/auth/permissions/history", daemon.ownerToken)).body,
    );
    expect(raceHistory.changes.filter((c) => c.kind === "action_preference")).toHaveLength(1);

    // 2. Reject + always_ask succeeds atomically
    submit(dev1, "req-study");
    const study = approvalOf(await dev1.next(approvalWithStatus("pending")));
    dev1.send({
      type: "approval_decision",
      requestId: "req-reject-always",
      approvalId: study.id,
      decision: "reject",
      digest: study.digest,
      note: "Not now",
      preference: { choice: "always_ask" },
    });
    await dev1.next(approvalWithStatus("rejected"));
    await daemon.nextToolResult();
    expect(daemon.mcp.calls).toHaveLength(1);

    const perms = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    expect(perms.preferences).toHaveLength(2);
  });

  it("persists preferences across restarts, syncs cross-device revocations, and preserves audit history", async () => {
    const daemon1 = await setupHarness({
      calls: [{ tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 75 } }],
    });
    const member = await daemon1.addMember("example-member");
    await daemon1.request("/auth/permissions/rules", daemon1.ownerToken, {
      kind: "risk_level",
      tool: "home_turn_on",
      risk: "write",
    });
    await daemon1.request("/auth/permissions/rules", daemon1.ownerToken, {
      kind: "standing_allowed",
      tool: "home_turn_on",
      allowed: true,
    });

    const memberDevA = await daemon1.device(member.token);
    const memberDevB = await daemon1.device(member.token);
    const ownerDev = await daemon1.device(daemon1.ownerToken);

    submit(memberDevA, "req-m1");
    const asked = approvalOf(await memberDevA.next(approvalWithStatus("pending")));
    memberDevA.send({
      type: "approval_decision",
      requestId: "req-m1-rem",
      approvalId: asked.id,
      decision: "approve",
      digest: asked.digest,
      preference: { choice: "remember" },
    });
    await memberDevA.next(approvalWithStatus("approved"));
    await daemon1.nextToolResult();

    // Live cross-device notification reaches member's other device & Owner
    const isActionPrefChange = (m: DaemonMessage) =>
      m.type === "rules_changed" && m.change.kind === "action_preference";
    expect(await memberDevB.next(isActionPrefChange)).toMatchObject({
      change: { kind: "action_preference", profile: "example-member", to: "remember" },
    });
    expect(await ownerDev.next(isActionPrefChange)).toMatchObject({
      change: { kind: "action_preference", profile: "example-member", to: "remember" },
    });

    // Restart daemon against same directory/DB
    const dir = daemon1.dir;
    const mcp = daemon1.mcp;
    await daemon1.stop();

    const daemon2 = await setupHarness({
      dir,
      fresh: false,
      existingMcp: mcp,
      calls: [
        // 1: Runs unasked after restart using persisted scoped Standing Approval
        { tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 75 } },
        // 2: After cross-device revocation by Owner, MUST ask again!
        { tool: "home_turn_on", args: { entity_id: "light.kitchen", brightness: 75 } },
      ],
    });
    const memberSession2 = await daemon2.signIn("example-member", MEMBER_PASSWORD);
    const memberWs2 = await daemon2.device(memberSession2.token);

    // 1. Persisted scoped Standing Approval lets call run unasked after restart
    submit(memberWs2, "req-after-restart");
    await daemon2.nextToolResult();
    expect(mcp.calls).toHaveLength(2);

    // Verify standingCalls audit entry references the grantChangeId
    const standingCalls = StandingCallsSchema.parse(
      (await daemon2.request("/auth/permissions/standing-calls", memberSession2.token)).body,
    );
    expect(standingCalls.calls).toHaveLength(1);
    const grantId = standingCalls.calls[0]?.grantChangeId;
    expect(grantId).toBeDefined();

    const perms2 = PermissionsSchema.parse(
      (await daemon2.request("/auth/permissions", daemon2.ownerToken)).body,
    );
    const memberPref = perms2.preferences?.find((p) => p.profile === "example-member");
    expect(memberPref).toBeDefined();
    if (memberPref === undefined) throw new Error("expected memberPref");

    // Owner revokes member's scoped Standing Approval -> member receives live rules_changed
    const revoked = await daemon2.request("/auth/permissions/rules", daemon2.ownerToken, {
      kind: "action_preference",
      tool: "home_turn_on",
      preferenceId: memberPref.id,
      profile: "example-member",
      choice: "use_default",
    });
    expect(revoked.status).toBe(200);
    expect(await memberWs2.next(isActionPrefChange)).toMatchObject({
      change: { kind: "action_preference", profile: "example-member", from: "remember", to: null },
    });

    // 2. Next matching call MUST ask again
    submit(memberWs2, "req-after-revoke");
    const askedAgain = approvalOf(await memberWs2.next(approvalWithStatus("pending")));
    memberWs2.send({
      type: "approval_decision",
      requestId: "req-after-revoke-reject",
      approvalId: askedAgain.id,
      decision: "reject",
      digest: askedAgain.digest,
    });
    await daemon2.nextToolResult();

    // Audit history: standingCalls outlives revocation, and rule history links grantChangeId
    const callsAfterRevoke = StandingCallsSchema.parse(
      (await daemon2.request("/auth/permissions/standing-calls", memberSession2.token)).body,
    );
    expect(callsAfterRevoke.calls).toHaveLength(1);
    expect(callsAfterRevoke.calls[0]?.grantChangeId).toBe(grantId);

    const history = RuleHistorySchema.parse(
      (await daemon2.request("/auth/permissions/history", memberSession2.token)).body,
    );
    const grantEntry = history.changes.find((c) => c.id === grantId);
    expect(grantEntry).toMatchObject({
      kind: "action_preference",
      to: "remember",
      scope: {
        agentId: "main",
        tool: "home_turn_on",
        target: { key: "entity_id", value: "light.kitchen" },
        conditions: { brightness: 75 },
      },
    });
    const revokeEntry = history.changes.at(-1);
    expect(revokeEntry).toMatchObject({
      kind: "action_preference",
      actor: "owner",
      profile: "example-member",
      from: "remember",
      to: null,
    });
    await vi.waitFor(() => {
      expect(mcp.calls).toHaveLength(2);
    });
  });

  it("respects argument-aware Risk level escalation (ADR 0006) without allowing Standing Approval for destructive calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-apref-risk-"));
    dirs.push(dir);
    const catalog = createToolCatalog();
    const profiles = openProfiles(join(dir, "profiles.sqlite"), { toolCatalog: catalog });
    closers.push(() => {
      profiles.close();
      return Promise.resolve();
    });
    await profiles.bootstrap("owner", OWNER_PASSWORD);
    const store = profiles.approvals;
    store.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: true },
    );

    const policyLight = store.policyForApproval({
      profileId: "owner",
      deciderId: "owner",
      agentId: "main",
      agentName: "Alfred",
      tool: "alfred_save_note",
      toolLabel: "Save a note",
      declared: "write",
      arguments: { text: "Safe note" },
    });
    expect(policyLight.canRemember).toBe(true);

    // Argument-aware escalation marks a sensitive call as destructive
    const policySensitive = store.policyForApproval({
      profileId: "owner",
      deciderId: "owner",
      agentId: "main",
      agentName: "Alfred",
      tool: "alfred_save_note",
      toolLabel: "Save a note",
      declared: "destructive",
      arguments: { text: "Erase archive" },
    });
    expect(policySensitive.canRemember).toBe(false);
    expect(policySensitive.effectiveRule).toMatchObject({
      effect: "ask",
      risk: "destructive",
      passwordRequired: true,
    });

    const safeRoute = store.route("owner", "alfred_save_note", "write", false, {
      agentId: "main",
      arguments: { text: "Safe note" },
    });
    const destructiveRoute = store.route("owner", "alfred_save_note", "destructive", false, {
      agentId: "main",
      arguments: { text: "Erase archive" },
    });
    expect(safeRoute).toEqual({ ask: true, risk: "write", deciderId: "owner" });
    expect(destructiveRoute).toEqual({ ask: true, risk: "destructive", deciderId: "owner" });
  });
});
