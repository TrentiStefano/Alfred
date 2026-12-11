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
  FollowUpsListSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type ConnectorClock,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-followup-owner-password";
const MEMBER_PASSWORD = "a-temporary-member-password";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 2, 2, 8, 0, 0);

function manualClock(): ConnectorClock & { advance(ms: number): void } {
  let now = START;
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

async function until<T>(
  read: () => Promise<T | undefined> | T | undefined,
  label = "condition",
): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (value === undefined) throw new Error(`${label} not reached yet`);
      return value;
    },
    { timeout: 5000, interval: 20 },
  );
}

function inputText(context: AiContext): string {
  return context.messages
    .map((message) =>
      message.role === "user"
        ? typeof message.content === "string"
          ? message.content
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
        : "",
    )
    .join("\n");
}

describe("Follow-ups", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(
    options: {
      replies?: FauxResponseStep[];
      dir?: string;
      clock?: ReturnType<typeof manualClock>;
      subagents?: Record<string, string>;
    } = {},
  ) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), "alfred-followups-"));
    if (options.dir === undefined) dirs.push(dir);
    if (options.subagents !== undefined) {
      mkdirSync(join(dir, "agents"), { recursive: true });
      for (const [id, name] of Object.entries(options.subagents)) {
        writeFileSync(
          join(dir, "agents", `${id}.md`),
          `---\nname: ${name}\ndescription: Helper ${name}\n---\nYou are ${name}.\n`,
        );
      }
    }
    const asked: string[] = [];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(
      (options.replies ?? []).map((step) =>
        typeof step === "function"
          ? (...args: Parameters<typeof step>) => {
              asked.push(inputText(args[0]));
              return step(...args);
            }
          : (context: AiContext) => {
              asked.push(inputText(context));
              return step;
            },
      ),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const clock = options.clock ?? manualClock();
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
          followUps: { store: store.followUps, profileId, now: () => clock.now() },
        }),
      { triggers: { clock, timeZone: "UTC" } },
    );
    if (options.dir === undefined) await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;

    async function signIn(username: string, password: string): Promise<string> {
      const response = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      return ProfileSessionSchema.parse(await response.json()).token;
    }
    const ownerToken = await signIn("owner", OWNER_PASSWORD);

    async function call(
      method: string,
      path: string,
      body?: unknown,
      token = ownerToken,
    ): Promise<{ status: number; json: unknown }> {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, json: await response.json() };
    }

    async function connectWs(threadId = DEFAULT_MAIN_THREAD_ID, token = ownerToken) {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
      closers.push(() => {
        ws.close();
      });
      const inbox: DaemonMessage[] = [];
      ws.on("message", (data: Buffer) => {
        inbox.push(parseDaemonMessage(JSON.parse(data.toString("utf8"))));
      });
      await new Promise<void>((resolve) => {
        ws.once("open", () => {
          resolve();
        });
      });
      ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token, threadId }));
      const snap = await until(() =>
        inbox.find((m): m is Extract<DaemonMessage, { type: "snapshot" }> => m.type === "snapshot"),
      );
      return { ws, inbox, snapshot: snap.thread };
    }

    async function openThread(threadId: string, token = ownerToken): Promise<ThreadSnapshot> {
      return (await connectWs(threadId, token)).snapshot;
    }

    return {
      dir,
      clock,
      asked,
      profiles,
      call,
      connectWs,
      openThread,
      signIn,
      ownerToken,
    };
  }

  it("schedules a Follow-up with no Approval and continues the same Thread at dueAt, gating tool calls", async () => {
    const dueIso = new Date(START + 2 * HOUR).toISOString();
    const daemon = await startDaemon({
      replies: [
        fauxAssistantMessage(
          fauxToolCall("follow_up", { when: dueIso, note: "Check parcel status." }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("I'll check again in two hours."),
        // Follow-up continuation at dueAt calls a write tool (parks for Approval)
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Parcel arrived" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Checked and saved the parcel note."),
      ],
    });

    const { ws, inbox } = await daemon.connectWs(DEFAULT_MAIN_THREAD_ID);
    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "req-schedule",
          text: "Remind me in two hours to check the parcel.",
        }),
      ),
    );

    const listed = await until(async () => {
      const res = await daemon.call("GET", `/auth/follow-ups?threadId=${DEFAULT_MAIN_THREAD_ID}`);
      const parsed = FollowUpsListSchema.parse(res.json);
      return parsed.followUps.length === 1 ? parsed.followUps : undefined;
    });
    expect(listed[0]).toMatchObject({
      threadId: DEFAULT_MAIN_THREAD_ID,
      agentId: "main",
      dueAt: dueIso,
      note: "Check parcel status.",
    });

    // Live delta also updated the Thread's pending Follow-ups.
    await until(() =>
      inbox.find(
        (m) =>
          m.type === "delta" && m.event.kind === "follow_ups" && m.event.followUps.length === 1,
      ),
    );
    expect(inbox.some((m) => m.type === "delta" && m.event.kind === "approval")).toBe(false);

    // Advance clock to dueAt (in 1-hour steps, matching MAX_WAIT_MS).
    inbox.length = 0;
    daemon.clock.advance(HOUR);
    expect(
      FollowUpsListSchema.parse((await daemon.call("GET", "/auth/follow-ups")).json).followUps,
    ).toHaveLength(1);
    expect(daemon.asked).toHaveLength(2);
    daemon.clock.advance(HOUR);

    // The continuation's write call parks as an Approval!
    const parked = await until(() =>
      inbox.find(
        (m): m is Extract<DaemonMessage, { type: "delta" }> =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    const approval =
      parked.event.kind === "approval"
        ? parked.event.approval
        : (() => {
            throw new Error("unreachable");
          })();
    expect(approval.tool).toBe("alfred_save_note");
    expect(daemon.asked.at(-1)).toContain("Check parcel status.");

    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "approve-followup-call",
        approvalId: approval.id,
        decision: "approve",
        digest: approval.digest,
      }),
    );

    await until(async () => {
      const snap = await daemon.openThread(DEFAULT_MAIN_THREAD_ID);
      return snap.messages.some((m) => m.text === "Checked and saved the parcel note.")
        ? snap
        : undefined;
    });

    const remaining = FollowUpsListSchema.parse(
      (await daemon.call("GET", "/auth/follow-ups")).json,
    );
    expect(remaining.followUps).toEqual([]);
  });

  it("cancels a pending Follow-up so it never runs, and isolates Profiles", async () => {
    const dueIso = new Date(START + 30 * MINUTE).toISOString();
    const daemon = await startDaemon({
      replies: [
        fauxAssistantMessage(fauxToolCall("follow_up", { when: dueIso, note: "Cancelled note." }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Scheduled."),
      ],
    });

    const owner = daemon.ownerToken;
    const created = await fetch(
      `http://127.0.0.1:${String((server as DaemonServer).port)}/auth/profiles`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
        body: JSON.stringify({ username: "example-member", password: MEMBER_PASSWORD }),
      },
    );
    expect(created.status).toBeLessThan(300);
    const temp = await daemon.signIn("example-member", MEMBER_PASSWORD);
    const changed = await daemon.call(
      "POST",
      "/auth/password",
      { password: "example-member-own-password" },
      temp,
    );
    const member = ProfileSessionSchema.parse(changed.json).token;

    const { ws } = await daemon.connectWs(DEFAULT_MAIN_THREAD_ID);
    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "req-cancel",
          text: "Schedule and cancel.",
        }),
      ),
    );
    const [pending] = await until(async () => {
      const res = await daemon.call("GET", "/auth/follow-ups");
      const parsed = FollowUpsListSchema.parse(res.json);
      return parsed.followUps.length === 1 ? parsed.followUps : undefined;
    });
    if (pending === undefined) throw new Error("expected pending follow-up");

    // Another Profile can't list or cancel it.
    expect(
      FollowUpsListSchema.parse(
        (await daemon.call("GET", "/auth/follow-ups", undefined, member)).json,
      ).followUps,
    ).toEqual([]);
    expect(
      (await daemon.call("DELETE", `/auth/follow-ups/${pending.id}`, undefined, member)).status,
    ).toBe(404);

    // Owner cancels it.
    expect(await daemon.call("DELETE", `/auth/follow-ups/${pending.id}`)).toEqual({
      status: 200,
      json: { id: pending.id },
    });
    expect(
      FollowUpsListSchema.parse((await daemon.call("GET", "/auth/follow-ups")).json).followUps,
    ).toEqual([]);

    daemon.clock.advance(HOUR);
    expect(daemon.asked).toHaveLength(2);
  });

  it("survives a restart and gives Subagents the follow_up Tool too", async () => {
    const clock = manualClock();
    const dueIso = new Date(START + 90 * MINUTE).toISOString();
    const first = await startDaemon({
      clock,
      subagents: { helper: "Helper" },
      replies: [
        fauxAssistantMessage(
          fauxToolCall("follow_up", { when: dueIso, note: "Follow up as Helper." }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Helper scheduled it."),
      ],
    });

    const { ws } = await first.connectWs("direct:helper");
    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: "direct:helper",
          requestId: "req-subagent",
          text: "Check again in 90 minutes.",
        }),
      ),
    );
    await until(async () => {
      const res = await first.call("GET", "/auth/follow-ups?threadId=direct:helper");
      const parsed = FollowUpsListSchema.parse(res.json);
      return parsed.followUps.length === 1 ? parsed.followUps : undefined;
    }, "first-listed");
    await until(async () => {
      const snap = await first.openThread("direct:helper");
      return snap.messages.some((m) => m.text === "Helper scheduled it.") ? snap : undefined;
    }, "first-done");
    ws.close();
    await server?.close();
    server = undefined;

    // Restart daemon and advance past dueAt.
    const second = await startDaemon({
      dir: first.dir,
      clock,
      subagents: { helper: "Helper" },
      replies: [fauxAssistantMessage("Helper followed up after restart.")],
    });
    const before = await second.openThread("direct:helper");
    expect(before.followUps).toHaveLength(1);

    clock.advance(HOUR);
    expect(
      FollowUpsListSchema.parse((await second.call("GET", "/auth/follow-ups")).json).followUps,
    ).toHaveLength(1);
    clock.advance(30 * MINUTE);

    const after = await until(async () => {
      const snap = await second.openThread("direct:helper");
      return snap.messages.some((m) => m.text === "Helper followed up after restart.")
        ? snap
        : undefined;
    }, "second-after");
    expect(after.followUps).toEqual([]);
    expect(second.asked.at(-1)).toContain("Follow up as Helper.");
  });
});
