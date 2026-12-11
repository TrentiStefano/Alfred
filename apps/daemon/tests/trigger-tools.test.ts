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

const OWNER_PASSWORD = "example-trigger-tools-owner-password";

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

async function until(done: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!done()) throw new Error("not yet");
    },
    { timeout: 4000, interval: 20 },
  );
}

const call = (name: string, args: Record<string, unknown>, id: string) =>
  fauxAssistantMessage(fauxToolCall(name, args as never, { id }), { stopReason: "toolUse" });

describe("Agent Tools for Triggers", () => {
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
   * A daemon whose Main Agent answers with `script` and, afterwards, reports each Tool result it was
   * given for the calls named in `ids`.
   */
  async function startDaemon(script: FauxResponseStep[], options: { subagent?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-trigger-tools-"));
    dirs.push(dir);
    if (options.subagent === true) {
      mkdirSync(join(dir, "agents"), { recursive: true });
      writeFileSync(
        join(dir, "agents", "helper.md"),
        "---\nname: Helper\ndescription: A helper\n---\nYou are Helper.\n",
      );
    }
    const toolNames: Record<string, string[]> = {};
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(script);
    const models = createModels();
    models.setProvider(faux.provider);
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
        }),
      { triggers: { timeZone: "UTC" } },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const signIn = await fetch(`${origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const session = ProfileSessionSchema.parse(await signIn.json());
    client = await connect(server.port, session.token);
    await client.next(isSnapshot);
    const talk = (text: string) => {
      client?.send(
        createSubmitMessage({ threadId: DEFAULT_MAIN_THREAD_ID, requestId: `r-${text}`, text }),
      );
    };
    /** Wait for the next pending Approval and answer it; returns what it showed. */
    const answer = async (decision: "approve" | "reject") => {
      const approval = approvalOf(await (client as Client).next(approvalWithStatus("pending")));
      (client as Client).send({
        type: "approval_decision",
        requestId: `d-${approval.id}`,
        approvalId: approval.id,
        decision,
        digest: approval.digest,
      });
      await (client as Client).next(
        approvalWithStatus(decision === "approve" ? "approved" : "rejected"),
      );
      return approval;
    };
    return { dir, profiles, toolNames, origin, token: session.token, talk, answer, faux };
  }

  const MONDAY_CALENDAR = {
    name: "Weekly calendar",
    agentId: "main",
    instructions: "Send me the week's calendar.",
    schedule: { kind: "weekdays", days: [1], time: "08:00" },
  };

  it("creates a Trigger only after the Approval, which shows every field", async () => {
    const results: string[] = [];
    const daemon = await startDaemon([
      call("trigger_create", MONDAY_CALENDAR, "c1"),
      (context: AiContext) => {
        results.push(toolResultText(context, "c1"));
        return fauxAssistantMessage("Done.");
      },
    ]);
    daemon.talk("Every Monday at 8, send me the week's calendar");
    const pending = approvalOf(await (client as Client).next(approvalWithStatus("pending")));
    expect(pending).toMatchObject({
      tool: "trigger_create",
      toolLabel: "Create a Trigger",
      risk: "write",
      arguments: {
        name: "Weekly calendar",
        agent: "Alfred (main)",
        schedule: "Every Monday at 08:00 (host time zone)",
        instructions: "Send me the week's calendar.",
        notify: "always",
        showContent: false,
        postInMainChat: false,
      },
    });
    expect(daemon.profiles.store.triggers.list("owner")).toEqual([]);

    (client as Client).send({
      type: "approval_decision",
      requestId: "d1",
      approvalId: pending.id,
      decision: "approve",
      digest: pending.digest,
    });
    await until(() => results.length > 0);
    const created = daemon.profiles.store.triggers.list("owner");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      name: "Weekly calendar",
      agentId: "main",
      schedule: { kind: "weekdays", days: [1], time: "08:00" },
      notify: "always",
      showContent: false,
      postInMainChat: false,
    });
    expect(results[0]).toContain("Created the Trigger");
  });

  it("creates nothing when the Approval is rejected", async () => {
    const results: string[] = [];
    const daemon = await startDaemon([
      call("trigger_create", { ...MONDAY_CALENDAR, notify: "never", postInMainChat: true }, "c1"),
      (context: AiContext) => {
        results.push(toolResultText(context, "c1"));
        return fauxAssistantMessage("Understood.");
      },
    ]);
    daemon.talk("Make a Trigger");
    const shown = await daemon.answer("reject");
    await until(() => results.length > 0);
    expect(results[0]).toContain("did not approve");
    expect(shown.arguments).toMatchObject({ notify: "never", postInMainChat: true });
    expect(daemon.profiles.store.triggers.list("owner")).toEqual([]);
  });

  it("gives the Agent a plain error, with no Approval, for an unknown Agent", async () => {
    const results: string[] = [];
    const daemon = await startDaemon([
      call("trigger_create", { ...MONDAY_CALENDAR, agentId: "nobody" }, "c1"),
      (context: AiContext) => {
        results.push(toolResultText(context, "c1"));
        return fauxAssistantMessage("It failed.");
      },
    ]);
    daemon.talk("Make a Trigger");
    await until(() => results.length > 0);
    expect(results[0]).toContain("That Agent does not exist in this Profile");
    expect(results[0]).toContain("main");
    expect(daemon.profiles.store.triggers.list("owner")).toEqual([]);
  });

  it("shows what an update changes, then pauses and deletes after Approval, keeping the Thread", async () => {
    const results: string[] = [];
    let id = "";
    const daemon = await startDaemon([
      () => {
        return call(
          "trigger_update",
          {
            id,
            name: "Monday digest",
            schedule: { kind: "daily", time: "09:15" },
            notify: "agent",
          },
          "u1",
        );
      },
      () => call("trigger_pause", { id }, "p1"),
      () => call("trigger_delete", { id }, "d1"),
      (context: AiContext) => {
        results.push(
          toolResultText(context, "u1"),
          toolResultText(context, "p1"),
          toolResultText(context, "d1"),
        );
        return fauxAssistantMessage("All done.");
      },
    ]);
    const trigger = daemon.profiles.store.triggers.create(
      "owner",
      { ...MONDAY_CALENDAR, schedule: { kind: "weekdays", days: [1], time: "08:00" } } as never,
      Date.now(),
    );
    id = trigger.id;

    daemon.talk("Tidy up my Trigger");
    const update = await daemon.answer("approve");
    expect(update).toMatchObject({
      tool: "trigger_update",
      arguments: {
        id,
        changes: {
          name: { from: "Weekly calendar", to: "Monday digest" },
          schedule: {
            from: "Every Monday at 08:00 (host time zone)",
            to: "Every day at 09:15 (host time zone)",
          },
          notify: { from: "always", to: "agent" },
        },
      },
    });
    const pause = await daemon.answer("approve");
    expect(pause.arguments).toMatchObject({ id, paused: { from: false, to: true } });
    expect(daemon.profiles.store.triggers.get("owner", id)).toMatchObject({
      name: "Monday digest",
      notify: "agent",
      paused: true,
    });
    const removal = await daemon.answer("approve");
    expect(removal).toMatchObject({ tool: "trigger_delete", risk: "write" });
    await until(() => results.length >= 3);

    expect(daemon.profiles.store.triggers.list("owner")).toEqual([]);
    const kept = daemon.profiles.store.triggers.byThread("owner", trigger.threadId);
    expect(kept).toMatchObject({ id, deleted: true });
    expect(results[0]).toContain("Updated the Trigger");
    expect(results[1]).toContain("Paused the Trigger");
    expect(results[2]).toContain("Thread and runs stay");
  });

  it("lists only the Profile's own Triggers", async () => {
    const results: string[] = [];
    const daemon = await startDaemon([
      call("trigger_list", {}, "l1"),
      (context: AiContext) => {
        results.push(toolResultText(context, "l1"));
        return fauxAssistantMessage("Listed.");
      },
    ]);
    const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
    const created = await fetch(`${daemon.origin}/auth/profiles`, {
      method: "POST",
      headers,
      body: JSON.stringify({ username: "example-member", password: "a-temporary-member-password" }),
    });
    expect(created.status).toBeLessThan(300);
    const signedIn = await fetch(`${daemon.origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "example-member", password: "a-temporary-member-password" }),
    });
    const temporary = ProfileSessionSchema.parse(await signedIn.json()).token;
    const changed = await fetch(`${daemon.origin}/auth/password`, {
      method: "POST",
      headers: { authorization: `Bearer ${temporary}`, "content-type": "application/json" },
      body: JSON.stringify({ password: "example-member-own-password" }),
    });
    const member = daemon.profiles.store.identity(
      ProfileSessionSchema.parse(await changed.json()).token,
    );
    expect(member).toBeDefined();
    daemon.profiles.store.triggers.create("owner", MONDAY_CALENDAR as never, Date.now());
    daemon.profiles.store.triggers.create(
      member?.id ?? "",
      { ...MONDAY_CALENDAR, name: "Someone else's" } as never,
      Date.now(),
    );
    daemon.talk("What Triggers do I have?");
    await until(() => results.length > 0);
    expect(results[0]).toContain("Weekly calendar");
    expect(results[0]).not.toContain("Someone else's");
  });

  it("gives only Main Agents the Tools, and lists them with their Risk levels", async () => {
    const seen: string[][] = [];
    const daemon = await startDaemon(
      [
        (context: AiContext) => {
          seen.push((context.tools ?? []).map((tool) => tool.name));
          return fauxAssistantMessage("Helped.");
        },
      ],
      { subagent: true },
    );
    const agents = daemon.profiles.agentsOf("owner");
    const triggerTools = [
      "trigger_list",
      "trigger_create",
      "trigger_update",
      "trigger_pause",
      "trigger_delete",
    ];
    expect(agents.find((agent) => agent.id === "main")?.tools).toEqual(
      expect.arrayContaining(triggerTools),
    );
    expect(agents.find((agent) => agent.id === "helper")?.tools).toEqual(
      expect.not.arrayContaining(triggerTools),
    );

    const subagentTrigger = daemon.profiles.store.triggers.create(
      "owner",
      { ...MONDAY_CALENDAR, agentId: "helper" } as never,
      Date.now(),
    );
    await daemon.profiles.triggers?.runNow(subagentTrigger);
    await until(() => seen.length > 0);
    expect(seen[0]).toBeDefined();
    for (const name of triggerTools) expect(seen[0]).not.toContain(name);

    const response = await fetch(`${daemon.origin}/auth/permissions`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    const permissions = PermissionsSchema.parse(await response.json());
    const risks = Object.fromEntries(
      permissions.tools.map((tool) => [tool.tool, tool.builtInRisk]),
    );
    expect(risks).toMatchObject({
      trigger_list: "read",
      trigger_create: "write",
      trigger_update: "write",
      trigger_pause: "write",
      trigger_delete: "write",
    });
  });
});
