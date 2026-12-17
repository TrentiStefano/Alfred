import { createECDH, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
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
  TriggerRunSchema,
  TriggerRunsListSchema,
  TriggerSchema,
  TriggersListSchema,
  createHelloMessage,
  createSubmitMessage,
  createSurfaceActionMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startApprovalNotifications,
  startDaemonServer,
  vapidKeySource,
  type ConnectorClock,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-trigger-owner-password";
const MEMBER_PASSWORD = "a-temporary-member-password";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 2026-03-02T06:00:00Z, a Monday morning; the test daemon keeps time in UTC. */
const START = Date.UTC(2026, 2, 2, 6, 0, 0);

/** A clock the test moves by hand: timers fire only when it is advanced past them. */
function manualClock(start = START): ConnectorClock & { advance(ms: number): void } {
  let now = start;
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

/** Every text the model was given in a turn, to see what a run asked the Agent. */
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

describe("Triggers", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A daemon whose Agents answer with `replies` in turn (a function step can fail the turn), on a
   * clock the test moves. `dir` reopens an earlier daemon's data.
   */
  async function startDaemon(
    options: {
      replies?: FauxResponseStep[];
      dir?: string;
      clock?: ReturnType<typeof manualClock>;
      timeZone?: string;
      subagents?: Record<string, string>;
    } = {},
  ) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), "alfred-triggers-"));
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
          triggerNotices: (threadId, title, text) =>
            store.triggers.recordNotice(profileId, threadId, title, text),
        }),
      { now: () => clock.now(), triggers: { clock, timeZone: options.timeZone ?? "UTC" } },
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

    /** The Trigger's Thread as a device sees it when it opens it. */
    async function openThread(threadId: string, token = ownerToken): Promise<ThreadSnapshot> {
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
      const first = await until(() =>
        inbox.find((message) => message.type === "snapshot" || message.type === "error"),
      );
      if (first.type !== "snapshot") throw new Error(`could not open ${threadId}`);
      return first.thread;
    }

    return {
      dir,
      clock,
      asked,
      profiles,
      call,
      openThread,
      async subscribeThread(threadId: string, token = ownerToken) {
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
        await until(() => inbox.find((message) => message.type === "snapshot"), "snapshot");
        return {
          ws,
          inbox,
          close: () => {
            ws.close();
          },
        };
      },
      signIn,
      ownerToken,
      async create(body: Record<string, unknown> = {}) {
        const { status, json } = await call("POST", "/auth/triggers", {
          name: "Morning Briefing",
          agentId: "main",
          instructions: "Summarise today's calendar.",
          schedule: { kind: "daily", time: "07:30" },
          ...body,
        });
        expect(status).toBe(201);
        return TriggerSchema.parse(json);
      },
      async runs(triggerId: string) {
        const { json } = await call("GET", `/auth/triggers/${triggerId}/runs`);
        return TriggerRunsListSchema.parse(json).runs;
      },
      async list(token = ownerToken) {
        const { json } = await call("GET", "/auth/triggers", undefined, token);
        return TriggersListSchema.parse(json).triggers;
      },
      /** Resolves once the Trigger has a finished run, newest first. */
      async finished(triggerId: string, count = 1) {
        return await until(async () => {
          const runs = (await this.runs(triggerId)).filter(
            (run) => run.status === "done" || run.status === "failed",
          );
          return runs.length >= count ? runs : undefined;
        });
      },
      /** Stop the daemon, which also closes its Profiles. */
      async close() {
        await server?.close();
        server = undefined;
      },
    };
  }

  it("runs a daily Trigger at its time in its own Thread, and plans the next run", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Two meetings today.")] });
    const trigger = await daemon.create();
    expect(trigger.nextRunAt).toBe("2026-03-02T07:30:00.000Z");
    expect(trigger.lastRun).toBeNull();
    expect(trigger.agentName.length).toBeGreaterThan(0);

    daemon.clock.advance(89 * MINUTE);
    expect(await daemon.runs(trigger.id)).toEqual([]);

    daemon.clock.advance(MINUTE);
    const [run] = await daemon.finished(trigger.id);
    expect(run).toMatchObject({
      reason: "scheduled",
      scheduledFor: "2026-03-02T07:30:00.000Z",
      status: "done",
    });
    expect(daemon.asked.join("\n")).toContain("Summarise today's calendar.");

    const thread = await daemon.openThread(trigger.threadId);
    expect(thread.kind).toBe("trigger");
    expect(thread.messages[0]?.triggerRun).toMatchObject({
      triggerId: trigger.id,
      runId: run?.id,
      triggerName: "Morning Briefing",
      reason: "scheduled",
    });
    expect(thread.messages.at(-1)).toMatchObject({ role: "agent", text: "Two meetings today." });

    const [listed] = await daemon.list();
    expect(listed?.nextRunAt).toBe("2026-03-03T07:30:00.000Z");
    expect(listed?.lastRun).toMatchObject({ id: run?.id, status: "done" });
  });

  it("starts a run at once with Run now", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Done early.")] });
    const trigger = await daemon.create();
    const { status, json } = await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    expect(status).toBe(202);
    expect(TriggerRunSchema.parse(json).reason).toBe("manual");
    const [run] = await daemon.finished(trigger.id);
    expect(run).toMatchObject({ reason: "manual", status: "done" });
    expect(run?.scheduledFor).toBeUndefined();
  });

  it("records a failed run with a plain reason", async () => {
    const daemon = await startDaemon({
      replies: [
        () => {
          throw new Error("The model provider is unavailable.");
        },
      ],
    });
    const trigger = await daemon.create();
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    const [run] = await daemon.finished(trigger.id);
    expect(run?.status).toBe("failed");
    expect(run?.error).toBeTruthy();
    const [listed] = await daemon.list();
    expect(listed?.lastRun?.status).toBe("failed");
  });

  it("keeps a Trigger's Thread read-only", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Done.")] });
    const trigger = await daemon.create();
    const ws = new WebSocket(`ws://127.0.0.1:${String((server as DaemonServer).port)}/ws`);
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
    ws.send(
      JSON.stringify({
        ...createHelloMessage(),
        sessionToken: daemon.ownerToken,
        threadId: trigger.threadId,
      }),
    );
    await until(() => inbox.find((message) => message.type === "snapshot"));
    ws.send(
      JSON.stringify(
        createSubmitMessage({ threadId: trigger.threadId, requestId: "reply-1", text: "More?" }),
      ),
    );
    const error = await until(() => inbox.find((message) => message.type === "error"));
    expect(error).toMatchObject({ code: "invalid_state" });
  });

  it("refuses a Trigger for an Agent the Profile doesn't have, and invalid input", async () => {
    const daemon = await startDaemon();
    expect(
      await daemon.call("POST", "/auth/triggers", {
        name: "Ghost",
        agentId: "no-such-agent",
        instructions: "Do something.",
        schedule: { kind: "daily", time: "07:30" },
      }),
    ).toEqual({ status: 400, json: { error: "unknown_agent" } });
    expect(
      (
        await daemon.call("POST", "/auth/triggers", {
          name: "Bad time",
          agentId: "main",
          instructions: "Do something.",
          schedule: { kind: "daily", time: "25:00" },
        })
      ).status,
    ).toBe(400);
  });

  it("keeps each Profile's Triggers to itself, the Owner's included", async () => {
    const daemon = await startDaemon();
    const trigger = await daemon.create();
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
    const temporary = await daemon.signIn("example-member", MEMBER_PASSWORD);
    const changed = await daemon.call(
      "POST",
      "/auth/password",
      { password: "example-member-own-password" },
      temporary,
    );
    const member = ProfileSessionSchema.parse(changed.json).token;

    expect(await daemon.list(member)).toEqual([]);
    for (const [method, path] of [
      ["DELETE", `/auth/triggers/${trigger.id}`],
      ["POST", `/auth/triggers/${trigger.id}/run`],
      ["GET", `/auth/triggers/${trigger.id}/runs`],
    ] as const) {
      expect((await daemon.call(method, path, undefined, member)).status).toBe(404);
    }
    await expect(daemon.openThread(trigger.threadId, member)).rejects.toThrow();

    const theirs = await daemon.call(
      "POST",
      "/auth/triggers",
      {
        name: "Member reminder",
        agentId: "main",
        instructions: "Remind me.",
        schedule: { kind: "daily", time: "08:00" },
      },
      member,
    );
    expect(theirs.status).toBe(201);
    expect((await daemon.list()).map((listed) => listed.name)).toEqual(["Morning Briefing"]);
  });

  it("deletes a Trigger but keeps its Thread", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Kept.")] });
    const trigger = await daemon.create();
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    await daemon.finished(trigger.id);
    expect(await daemon.call("DELETE", `/auth/triggers/${trigger.id}`)).toEqual({
      status: 200,
      json: { id: trigger.id },
    });
    expect(await daemon.list()).toEqual([]);
    expect((await daemon.call("POST", `/auth/triggers/${trigger.id}/run`)).status).toBe(404);
    const thread = await daemon.openThread(trigger.threadId);
    expect(thread.messages.at(-1)).toMatchObject({ role: "agent", text: "Kept." });

    daemon.clock.advance(2 * HOUR);
    expect(daemon.asked).toHaveLength(1);
  });

  it("keeps Triggers and their schedule across a restart", async () => {
    const clock = manualClock();
    const first = await startDaemon({ clock });
    const trigger = await first.create();
    await first.close();

    const second = await startDaemon({
      dir: first.dir,
      clock,
      replies: [fauxAssistantMessage("After the restart.")],
    });
    expect((await second.list()).map((listed) => listed.id)).toEqual([trigger.id]);
    // The scheduler waits an hour at most, then plans the rest of the wait.
    clock.advance(HOUR);
    expect(await second.runs(trigger.id)).toEqual([]);
    clock.advance(30 * MINUTE);
    const [run] = await second.finished(trigger.id);
    expect(run).toMatchObject({ reason: "scheduled", status: "done" });
  });

  /**
   * A daily 07:30 Trigger, the daemon stopped from Mon 06:00, and started again `off` later.
   * 2 days 3 hours is Wednesday 09:00 (3 missed due times, the latest 1.5 hours late); 2 days 8
   * hours is Wednesday 14:00 (the latest 6.5 hours late).
   */
  async function restartedAfter(off: number, replies: FauxResponseStep[] = []) {
    const clock = manualClock();
    const first = await startDaemon({ clock });
    const trigger = await first.create();
    await first.close();
    clock.advance(off);
    const second = await startDaemon({ dir: first.dir, clock, replies });
    return { clock, trigger, daemon: second };
  }

  it("runs once after a restart that missed 3 daily runs, the latest under 6 hours late", async () => {
    const { trigger, daemon } = await restartedAfter(51 * HOUR, [
      fauxAssistantMessage("Caught up."),
    ]);
    const [run] = await daemon.finished(trigger.id);
    expect(run).toMatchObject({
      reason: "scheduled",
      scheduledFor: "2026-03-04T07:30:00.000Z",
      status: "done",
    });
    expect(await daemon.runs(trigger.id)).toHaveLength(1);
  });

  it("records a due time over 6 hours late as missed, with a card in the Thread and no run", async () => {
    const { trigger, daemon } = await restartedAfter(56 * HOUR);
    const [missed] = await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length > 0 ? runs : undefined;
    });
    expect(missed).toMatchObject({ status: "missed", scheduledFor: "2026-03-04T07:30:00.000Z" });
    const runs = await daemon.runs(trigger.id);
    expect(runs).toHaveLength(1);
    expect(daemon.asked).toEqual([]);
    const thread = await daemon.openThread(trigger.threadId);
    expect(thread.messages).toHaveLength(1);
    expect(thread.messages[0]?.triggerNote).toMatchObject({
      kind: "missed",
      runId: missed?.id,
      triggerName: "Morning Briefing",
      text: "Morning Briefing didn't run at 07:30 (Alfred was off).",
    });
    const [listed] = await daemon.list();
    expect(listed?.lastRun?.status).toBe("missed");
  });

  it("runs a missed due time with Run now, as a manual run", async () => {
    const { trigger, daemon } = await restartedAfter(56 * HOUR, [fauxAssistantMessage("Late.")]);
    const [missed] = await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length > 0 ? runs : undefined;
    });
    const path = `/auth/triggers/${trigger.id}/runs/${missed?.id ?? ""}`;
    const { status, json } = await daemon.call("POST", `${path}/run`);
    expect(status).toBe(202);
    expect(TriggerRunSchema.parse(json)).toMatchObject({ id: missed?.id, reason: "manual" });
    const [run] = await daemon.finished(trigger.id);
    expect(run).toMatchObject({
      id: missed?.id,
      reason: "manual",
      status: "done",
      scheduledFor: "2026-03-04T07:30:00.000Z",
    });
    expect(await daemon.runs(trigger.id)).toHaveLength(1);
    expect(daemon.asked.join("\n")).toContain("Summarise today's calendar.");
    expect((await daemon.call("POST", `${path}/run`)).status).toBe(409);
    expect((await daemon.call("POST", `${path}/skip`)).status).toBe(409);
  });

  it("records a missed due time as skipped with Skip, and runs nothing", async () => {
    const { trigger, daemon } = await restartedAfter(56 * HOUR);
    const [missed] = await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length > 0 ? runs : undefined;
    });
    const path = `/auth/triggers/${trigger.id}/runs/${missed?.id ?? ""}`;
    const { status, json } = await daemon.call("POST", `${path}/skip`);
    expect(status).toBe(200);
    expect(TriggerRunSchema.parse(json)).toMatchObject({ id: missed?.id, status: "skipped" });
    expect((await daemon.call("POST", `${path}/run`)).status).toBe(409);
    expect(daemon.asked).toEqual([]);
    expect((await daemon.runs(trigger.id)).map((run) => run.status)).toEqual(["skipped"]);
  });

  it("keeps a run of another Trigger out of the missed card's answers", async () => {
    const { trigger, daemon } = await restartedAfter(56 * HOUR);
    const [missed] = await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length > 0 ? runs : undefined;
    });
    const other = await daemon.create({ name: "Evening check" });
    const path = `/auth/triggers/${other.id}/runs/${missed?.id ?? ""}`;
    expect((await daemon.call("POST", `${path}/skip`)).status).toBe(404);
    expect((await daemon.call("POST", `${path}/run`)).status).toBe(404);
  });

  it("skips an unanswered missed due time at the Trigger's next due time", async () => {
    const { trigger, daemon } = await restartedAfter(56 * HOUR, [fauxAssistantMessage("On time.")]);
    await until(async () => ((await daemon.runs(trigger.id)).length > 0 ? true : undefined));
    // Thursday 08:00: the 07:30 run came due again.
    await pass(daemon, 18 * HOUR);
    const runs = await daemon.runs(trigger.id);
    expect(runs.map((run) => [run.status, run.scheduledFor])).toEqual([
      ["done", "2026-03-05T07:30:00.000Z"],
      ["skipped", "2026-03-04T07:30:00.000Z"],
    ]);
  });

  it("skips a due time while the previous run is unfinished, with a skipped run card", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Next day.")] });
    const trigger = await daemon.create();
    const { store } = daemon.profiles;
    const stored = store.triggers.active().find((candidate) => candidate.id === trigger.id);
    if (stored === undefined) throw new Error("no Trigger");
    // A run still going, such as one waiting for an Approval.
    const going = store.triggers.startRun(stored, "manual", daemon.clock.now());
    store.triggers.setRunStatus(trigger.id, "waiting_approval");
    await pass(daemon, 2 * HOUR);
    const skipped = await until(async () =>
      (await daemon.runs(trigger.id)).find((run) => run.status === "skipped"),
    );
    expect(skipped).toMatchObject({
      reason: "scheduled",
      scheduledFor: "2026-03-02T07:30:00.000Z",
      error: "The previous run was still going.",
    });
    expect(daemon.asked).toEqual([]);
    const thread = await daemon.openThread(trigger.threadId);
    expect(thread.messages.at(-1)?.triggerNote).toMatchObject({
      kind: "skipped",
      runId: skipped.id,
      text: "Morning Briefing skipped its 07:30 run: the previous run was still going.",
    });
    // The skip does not stop the next due time once the old run is over.
    store.triggers.finishRun(going.id, "done", daemon.clock.now());
    await pass(daemon, 24 * HOUR);
    const runs = await daemon.runs(trigger.id);
    expect(runs.map((run) => run.status)).toEqual(["done", "skipped", "done"]);
  });

  /**
   * Move the clock in steps of at most an hour. After each step, wait until the runs it started
   * are over, which leaves the scheduler free to plan the next wait.
   */
  async function pass(daemon: Awaited<ReturnType<typeof startDaemon>>, ms: number) {
    for (let left = ms; left > 0; left -= HOUR) {
      daemon.clock.advance(Math.min(left, HOUR));
      await vi.waitFor(async () => {
        for (const trigger of await daemon.list()) {
          const runs = await daemon.runs(trigger.id);
          if (runs.some((run) => run.status === "running")) throw new Error("a run is going");
        }
      });
    }
  }

  it("runs a weekday Trigger only on its days", async () => {
    const daemon = await startDaemon({
      replies: [fauxAssistantMessage("One."), fauxAssistantMessage("Two.")],
    });
    // 2026-03-02 is a Monday; the Trigger is made at 06:00.
    const trigger = await daemon.create({
      schedule: { kind: "weekdays", days: [1, 3], time: "07:30" },
    });
    expect(trigger.nextRunAt).toBe("2026-03-02T07:30:00.000Z");
    await pass(daemon, 2 * HOUR);
    await daemon.finished(trigger.id, 1);
    // Tuesday passes without a run, Wednesday runs.
    await pass(daemon, 24 * HOUR);
    expect(await daemon.runs(trigger.id)).toHaveLength(1);
    await pass(daemon, 24 * HOUR);
    const runs = await daemon.finished(trigger.id, 2);
    expect(runs[0]?.scheduledFor).toBe("2026-03-04T07:30:00.000Z");
  });

  it("plans a monthly Trigger on the 31st for the last day of short months", async () => {
    const daemon = await startDaemon();
    const trigger = await daemon.create({
      schedule: { kind: "monthly", months: [2, 4], day: 31, time: "09:00" },
    });
    expect(trigger.nextRunAt).toBe("2026-04-30T09:00:00.000Z");
    const last = await daemon.create({
      schedule: { kind: "monthly", months: [2], day: "last", time: "09:00" },
    });
    expect(last.nextRunAt).toBe("2027-02-28T09:00:00.000Z");
    const yearly = await daemon.create({
      schedule: { kind: "yearly", month: 12, day: 25, time: "09:00" },
    });
    expect(yearly.nextRunAt).toBe("2026-12-25T09:00:00.000Z");
  });

  it("runs a once Trigger once, then shows it finished with no next run", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Reminder.")] });
    const trigger = await daemon.create({
      schedule: { kind: "once", date: "2026-03-02", time: "07:00" },
    });
    expect(trigger).toMatchObject({ finished: false, paused: false });
    expect(trigger.nextRunAt).toBe("2026-03-02T07:00:00.000Z");
    await pass(daemon, 2 * HOUR);
    await daemon.finished(trigger.id);
    await pass(daemon, 48 * HOUR);
    expect(await daemon.runs(trigger.id)).toHaveLength(1);
    const [listed] = await daemon.list();
    expect(listed).toMatchObject({ finished: true, nextRunAt: null });
    expect(listed?.lastRun?.status).toBe("done");
  });

  it("follows daylight-saving changes in the host's zone", async () => {
    // 2026-03-28T05:00Z; Europe/Rome moves its clocks forward the next night.
    const clock = manualClock(Date.UTC(2026, 2, 28, 5, 0, 0));
    const daemon = await startDaemon({
      clock,
      timeZone: "Europe/Rome",
      replies: [fauxAssistantMessage("One."), fauxAssistantMessage("Two.")],
    });
    const trigger = await daemon.create();
    expect(trigger.nextRunAt).toBe("2026-03-28T06:30:00.000Z");
    await pass(daemon, 3 * HOUR);
    await daemon.finished(trigger.id, 1);
    const [next] = await daemon.list();
    expect(next?.nextRunAt).toBe("2026-03-29T05:30:00.000Z");
    await pass(daemon, 24 * HOUR);
    const runs = await daemon.finished(trigger.id, 2);
    expect(runs[0]?.scheduledFor).toBe("2026-03-29T05:30:00.000Z");
  });

  it("edits every field, and plans the new schedule without firing missed times", async () => {
    const daemon = await startDaemon();
    const trigger = await daemon.create();
    await pass(daemon, 80 * MINUTE);

    // 07:20 on Monday: a 07:00 schedule has already passed today and is not run retroactively.
    const edited = await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, {
      name: "Weekly review",
      instructions: "Review the week.",
      schedule: { kind: "weekdays", days: [1], time: "07:00" },
    });
    expect(edited.status).toBe(200);
    expect(TriggerSchema.parse(edited.json)).toMatchObject({
      name: "Weekly review",
      instructions: "Review the week.",
      schedule: { kind: "weekdays", days: [1], time: "07:00" },
      nextRunAt: "2026-03-09T07:00:00.000Z",
    });
    await pass(daemon, 2 * HOUR);
    expect(await daemon.runs(trigger.id)).toEqual([]);

    expect(
      (await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, { agentId: "no-such-agent" }))
        .json,
    ).toEqual({ error: "unknown_agent" });
    for (const body of [{}, { schedule: { kind: "daily", time: "99:00" } }, { color: "red" }]) {
      expect((await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, body)).status).toBe(400);
    }
    expect((await daemon.call("PATCH", "/auth/triggers/missing", { name: "x" })).status).toBe(404);
    expect((await daemon.list())[0]?.name).toBe("Weekly review");
  });

  it("pauses and resumes a Trigger; a paused Trigger never runs", async () => {
    const daemon = await startDaemon({ replies: [fauxAssistantMessage("Back again.")] });
    const trigger = await daemon.create();
    const paused = await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, { paused: true });
    expect(TriggerSchema.parse(paused.json)).toMatchObject({ paused: true, nextRunAt: null });

    await pass(daemon, 26 * HOUR);
    expect(await daemon.runs(trigger.id)).toEqual([]);
    expect((await daemon.call("POST", `/auth/triggers/${trigger.id}/run`)).status).toBe(409);
    expect((await daemon.list())[0]).toMatchObject({ paused: true, nextRunAt: null });

    // Resumed at 08:00 on Tuesday: the missed 07:30 runs are not made up.
    const resumed = await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, { paused: false });
    expect(TriggerSchema.parse(resumed.json)).toMatchObject({
      paused: false,
      nextRunAt: "2026-03-04T07:30:00.000Z",
    });
    await pass(daemon, 2 * HOUR);
    expect(await daemon.runs(trigger.id)).toEqual([]);
    await pass(daemon, 24 * HOUR);
    const [run] = await daemon.finished(trigger.id);
    expect(run?.scheduledFor).toBe("2026-03-04T07:30:00.000Z");
  });

  it("keeps another Profile from editing a Trigger", async () => {
    const daemon = await startDaemon();
    const trigger = await daemon.create();
    await daemon.call(
      "POST",
      "/auth/profiles",
      { username: "example-member", password: MEMBER_PASSWORD },
      daemon.ownerToken,
    );
    const temporary = await daemon.signIn("example-member", MEMBER_PASSWORD);
    const changed = await daemon.call(
      "POST",
      "/auth/password",
      { password: "example-member-own-password" },
      temporary,
    );
    const member = ProfileSessionSchema.parse(changed.json).token;
    expect(
      (await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, { paused: true }, member)).status,
    ).toBe(404);
    expect((await daemon.list())[0]?.paused).toBe(false);
  });

  it("parks a write call in a Trigger run, pushes, shows waiting_approval, and continues on approve", async () => {
    const pushed: string[] = [];
    const pushServer: Server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        pushed.push(req.url ?? "");
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((resolve) =>
      pushServer.listen(0, "127.0.0.1", () => {
        resolve();
      }),
    );
    const pushPort = (pushServer.address() as { port: number }).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          pushServer.closeAllConnections();
          pushServer.close(() => {
            resolve();
          });
        }),
    );

    const dir = mkdtempSync(join(tmpdir(), "alfred-triggers-push-"));
    dirs.push(dir);
    const vapidPath = join(dir, "vapid.json");
    const keys = vapidKeySource(vapidPath, "mailto:test@example.invalid");

    const clock = manualClock();
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Trigger note" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Saved the note from Trigger."),
    ]);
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
          triggerNotices: (threadId, title, text) =>
            store.triggers.recordNotice(profileId, threadId, title, text),
        }),
      { now: () => clock.now(), triggers: { clock, timeZone: "UTC" } },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const stopNotifier = startApprovalNotifications({
      approvals: profiles.store.approvals,
      subscriptions: profiles.store.pushSubscriptions,
      keys,
      now: () => clock.now(),
    });
    closers.push(stopNotifier);
    server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      pushPublicKey: () => keys().publicKey,
      pushEndpoints: () => true,
    });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const signInRes = await fetch(`${origin}/auth/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
    });
    const token = ProfileSessionSchema.parse(await signInRes.json()).token;
    const ecdh = createECDH("prime256v1");
    const enableRes = await fetch(`${origin}/auth/push/enable`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: `http://127.0.0.1:${String(pushPort)}/push/device-1`,
        keys: {
          p256dh: ecdh.generateKeys().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        },
        appOrigin: "https://alfred.example.invalid",
      }),
    });
    expect(enableRes.status).toBe(200);

    const created = await fetch(`${origin}/auth/triggers`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Note Trigger",
        agentId: "main",
        instructions: "Save a note.",
        schedule: { kind: "daily", time: "07:30" },
      }),
    });
    const trigger = TriggerSchema.parse(await created.json());

    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws`);
    closers.push(() => {
      ws.close();
    });
    const inbox: DaemonMessage[] = [];
    ws.on("message", (data: Buffer) => {
      inbox.push(parseDaemonMessage(JSON.parse(data.toString("utf8"))));
    });
    await new Promise<void>((resolve) =>
      ws.once("open", () => {
        resolve();
      }),
    );
    ws.send(
      JSON.stringify({ ...createHelloMessage(), sessionToken: token, threadId: trigger.threadId }),
    );
    await until(() => inbox.find((m) => m.type === "snapshot"));

    await fetch(`${origin}/auth/triggers/${trigger.id}/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

    const pendingMsg = await until(() =>
      inbox.find(
        (m): m is Extract<DaemonMessage, { type: "delta" }> =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    const approval: Approval =
      pendingMsg.event.kind === "approval"
        ? pendingMsg.event.approval
        : (() => {
            throw new Error("unreachable");
          })();
    expect(approval.tool).toBe("alfred_save_note");
    expect(approval.threadId).toBe(trigger.threadId);
    await until(() => (pushed.length > 0 ? pushed : undefined), "pushed");

    const waitingRun = await until(async () => {
      const res = await fetch(`${origin}/auth/triggers/${trigger.id}/runs`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const list = TriggerRunsListSchema.parse(await res.json());
      return list.runs[0]?.status === "waiting_approval" ? list.runs[0] : undefined;
    }, "waitingRun");
    expect(waitingRun.status).toBe("waiting_approval");

    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "approve-trigger-call",
        approvalId: approval.id,
        decision: "approve",
        digest: approval.digest,
      }),
    );

    const doneRun = await until(async () => {
      const res = await fetch(`${origin}/auth/triggers/${trigger.id}/runs`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const list = TriggerRunsListSchema.parse(await res.json());
      return list.runs[0]?.status === "done" ? list.runs[0] : undefined;
    }, "doneRun");
    expect(doneRun.status).toBe("done");
  });

  it("ends a Trigger run cleanly with a plain note when an Approval is rejected or expires", async () => {
    const clock = manualClock();
    const daemon = await startDaemon({
      clock,
      replies: [
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Rejected note" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Skipped saving because it was not approved."),
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "Expired note" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Skipped saving because the Approval expired."),
      ],
    });
    const trigger = await daemon.create();

    const ws = new WebSocket(`ws://127.0.0.1:${String((server as DaemonServer).port)}/ws`);
    closers.push(() => {
      ws.close();
    });
    const inbox: DaemonMessage[] = [];
    ws.on("message", (data: Buffer) => {
      inbox.push(parseDaemonMessage(JSON.parse(data.toString("utf8"))));
    });
    await new Promise<void>((resolve) =>
      ws.once("open", () => {
        resolve();
      }),
    );
    ws.send(
      JSON.stringify({
        ...createHelloMessage(),
        sessionToken: daemon.ownerToken,
        threadId: trigger.threadId,
      }),
    );
    await until(() => inbox.find((m) => m.type === "snapshot"));

    // 1. Reject
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    const firstPending = await until(() =>
      inbox.find(
        (m): m is Extract<DaemonMessage, { type: "delta" }> =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    const firstApproval =
      firstPending.event.kind === "approval"
        ? firstPending.event.approval
        : (() => {
            throw new Error("unreachable");
          })();
    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "reject-trigger-call",
        approvalId: firstApproval.id,
        decision: "reject",
        digest: firstApproval.digest,
      }),
    );
    const [rejectedRun] = await daemon.finished(trigger.id);
    expect(rejectedRun?.status).toBe("done");
    const afterReject = await daemon.openThread(trigger.threadId);
    expect(afterReject.messages.at(-1)).toMatchObject({
      role: "agent",
      text: "Skipped saving because it was not approved.",
    });

    // 2. Expire (advance clock past 7 days and sweep)
    inbox.length = 0;
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    await until(() =>
      inbox.find(
        (m) =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    // Stop the scheduler before advancing 8 days so daily runs don't fire during the expiry jump.
    daemon.profiles.triggers?.stop();
    clock.advance(8 * 24 * HOUR);
    const { woken } = daemon.profiles.store.approvals.expireDue((err) => {
      throw err;
    });
    expect(woken).toHaveLength(1);
    const firstWoken = woken[0];
    if (firstWoken === undefined) throw new Error("expected woken approval");
    const runtime = await daemon.profiles.runtimeFor("owner", "main");
    await runtime.wakeApproval?.(firstWoken.taskId, firstWoken.approval.id);

    const runs = await until(async () => {
      const list = await daemon.runs(trigger.id);
      return list[0]?.status === "done" && list.length === 2 ? list : undefined;
    }, "expiredRun");
    expect(runs[0]?.status).toBe("done");
    const afterExpire = await daemon.openThread(trigger.threadId);
    expect(afterExpire.messages.at(-1)).toMatchObject({
      role: "agent",
      text: "Skipped saving because the Approval expired.",
    });
  });

  it("applies Standing Approval in unattended runs only when standingUnattended is on, and never for destructive calls", async () => {
    const daemon = await startDaemon({
      replies: [
        // 1. Chat: covered by Standing Approval
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "In chat" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Saved in chat."),
        // 2. Trigger without standingUnattended: parks
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "In trigger 1" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Done trigger 1."),
        // 3. Trigger with standingUnattended: runs without asking
        fauxAssistantMessage(fauxToolCall("alfred_save_note", { text: "In trigger 2" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Done trigger 2."),
        // 4. Destructive call in Trigger with standingUnattended: still parks
        fauxAssistantMessage(fauxToolCall("alfred_delete_note", { text: "In chat" }), {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Deleted after approval."),
      ],
    });

    await daemon.call("POST", "/auth/permissions/rules", {
      kind: "standing_allowed",
      tool: "alfred_save_note",
      allowed: true,
    });
    await daemon.call("POST", "/auth/permissions/rules", {
      kind: "standing_approval",
      tool: "alfred_save_note",
      granted: true,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${String((server as DaemonServer).port)}/ws`);
    closers.push(() => {
      ws.close();
    });
    const inbox: DaemonMessage[] = [];
    ws.on("message", (data: Buffer) => {
      inbox.push(parseDaemonMessage(JSON.parse(data.toString("utf8"))));
    });
    await new Promise<void>((resolve) =>
      ws.once("open", () => {
        resolve();
      }),
    );
    ws.send(
      JSON.stringify({
        ...createHelloMessage(),
        sessionToken: daemon.ownerToken,
        threadId: DEFAULT_MAIN_THREAD_ID,
      }),
    );
    await until(() => inbox.find((m) => m.type === "snapshot"));

    // 1. Chat: runs without Approval
    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "chat-1",
          text: "Save a note.",
        }),
      ),
    );
    await until(() => inbox.find((m) => m.type === "delta" && m.event.kind === "turn_finish"));
    expect(inbox.some((m) => m.type === "delta" && m.event.kind === "approval")).toBe(false);

    // 2. Trigger without standingUnattended: parks!
    const trigger = await daemon.create();
    inbox.length = 0;
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    const parked1 = await until(() =>
      inbox.find(
        (m): m is Extract<DaemonMessage, { type: "delta" }> =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    const app1 =
      parked1.event.kind === "approval"
        ? parked1.event.approval
        : (() => {
            throw new Error("unreachable");
          })();
    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "approve-1",
        approvalId: app1.id,
        decision: "approve",
        digest: app1.digest,
      }),
    );
    await daemon.finished(trigger.id);

    // 3. Enable standingUnattended: Trigger runs without Approval!
    await daemon.call("POST", "/auth/permissions/rules", {
      kind: "standing_unattended",
      tool: "alfred_save_note",
      allowed: true,
    });
    const perms = PermissionsSchema.parse((await daemon.call("GET", "/auth/permissions")).json);
    expect(perms.tools.find((t) => t.tool === "alfred_save_note")).toMatchObject({
      standingApproval: true,
      standingUnattended: true,
    });
    const history = RuleHistorySchema.parse(
      (await daemon.call("GET", "/auth/permissions/history")).json,
    );
    expect(history.changes.some((c) => c.kind === "standing_unattended" && c.to === true)).toBe(
      true,
    );

    inbox.length = 0;
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length === 2 && runs[0]?.status === "done" ? runs : undefined;
    });
    expect(inbox.some((m) => m.type === "delta" && m.event.kind === "approval")).toBe(false);

    // 4. Destructive call always parks!
    inbox.length = 0;
    await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    const parkedDestructive = await until(() =>
      inbox.find(
        (m): m is Extract<DaemonMessage, { type: "delta" }> =>
          m.type === "delta" &&
          m.event.kind === "approval" &&
          m.event.approval.status === "pending",
      ),
    );
    const appDestructive =
      parkedDestructive.event.kind === "approval"
        ? parkedDestructive.event.approval
        : (() => {
            throw new Error("unreachable");
          })();
    expect(appDestructive.tool).toBe("alfred_delete_note");
    expect(appDestructive.risk).toBe("destructive");
    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "approve-destructive",
        approvalId: appDestructive.id,
        decision: "approve",
        digest: appDestructive.digest,
        password: OWNER_PASSWORD,
      }),
    );
    await until(async () => {
      const runs = await daemon.runs(trigger.id);
      return runs.length === 3 && runs[0]?.status === "done" ? runs : undefined;
    });
  });

  it("posts a Trigger card in the Main Agent Thread when postInMainChat is on, and gives the Main Agent its content as context", async () => {
    const daemon = await startDaemon({
      subagents: { helper: "Helper" },
      replies: [
        fauxAssistantMessage("Off-chat result."),
        fauxAssistantMessage("Two meetings and a parcel."),
        fauxAssistantMessage("Filing the second item now."),
        fauxAssistantMessage("Subagent check complete."),
      ],
    });

    // 1. Trigger with postInMainChat off (default): nothing in main chat.
    const quiet = await daemon.create({ name: "Quiet" });
    expect(quiet.postInMainChat).toBe(false);
    await daemon.call("POST", `/auth/triggers/${quiet.id}/run`);
    await daemon.finished(quiet.id);
    const mainBefore = await daemon.openThread(DEFAULT_MAIN_THREAD_ID);
    expect(mainBefore.messages).toEqual([]);

    // 2. Trigger with postInMainChat on: posts card to main chat, and Main Agent reads it.
    const ws = new WebSocket(`ws://127.0.0.1:${String((server as DaemonServer).port)}/ws`);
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
    ws.send(
      JSON.stringify({
        ...createHelloMessage(),
        sessionToken: daemon.ownerToken,
        threadId: DEFAULT_MAIN_THREAD_ID,
      }),
    );
    await until(() => inbox.find((m) => m.type === "snapshot"));

    const briefing = await daemon.create({ name: "Morning Briefing", postInMainChat: true });
    expect(briefing.postInMainChat).toBe(true);
    await daemon.call("POST", `/auth/triggers/${briefing.id}/run`);
    await daemon.finished(briefing.id);
    const afterBriefing = await daemon.openThread(DEFAULT_MAIN_THREAD_ID);
    expect(afterBriefing.messages.some((m) => m.triggerCard?.triggerId === briefing.id)).toBe(true);

    const cardDelta = await until(
      () => inbox.find((m) => m.type === "delta" && m.event.kind === "trigger_card"),
      "cardDelta",
    );
    expect(cardDelta).toMatchObject({
      type: "delta",
      event: {
        kind: "trigger_card",
        triggerCard: {
          triggerId: briefing.id,
          triggerName: "Morning Briefing",
          threadId: briefing.threadId,
          status: "done",
          text: "Two meetings and a parcel.",
        },
      },
    });

    // Main Agent's next turn receives the card's content as context.
    ws.send(
      JSON.stringify(
        createSubmitMessage({
          threadId: DEFAULT_MAIN_THREAD_ID,
          requestId: "follow-up-in-main",
          text: "ok, file the second one",
        }),
      ),
    );
    await until(
      () =>
        inbox.find(
          (m) => m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId !== "",
        ) && (daemon.asked.length >= 3 ? true : undefined),
      "mainTurn",
    );
    expect(daemon.asked[2]).toContain("Morning Briefing");
    expect(daemon.asked[2]).toContain("Two meetings and a parcel.");
    expect(daemon.asked[2]).toContain("ok, file the second one");

    // 3. A Trigger run by a Subagent still posts its card to the Profile's Main Agent Thread.
    const subTrigger = await daemon.create({
      name: "Subagent Watch",
      agentId: "helper",
      postInMainChat: true,
    });
    await daemon.call("POST", `/auth/triggers/${subTrigger.id}/run`);
    await daemon.finished(subTrigger.id);

    const subCardDelta = await until(
      () =>
        inbox.find(
          (m) =>
            m.type === "delta" &&
            m.event.kind === "trigger_card" &&
            m.event.triggerCard.triggerId === subTrigger.id,
        ),
      "subCardDelta",
    );
    expect(subCardDelta).toMatchObject({
      type: "delta",
      event: {
        kind: "trigger_card",
        triggerCard: {
          triggerId: subTrigger.id,
          triggerName: "Subagent Watch",
          threadId: subTrigger.threadId,
          status: "done",
          text: "Subagent check complete.",
        },
      },
    });

    // Snapshot also includes both Trigger cards.
    const mainSnapshot = await daemon.openThread(DEFAULT_MAIN_THREAD_ID);
    const cards = mainSnapshot.messages.filter((m) => m.triggerCard !== undefined);
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => c.triggerCard?.triggerName)).toEqual([
      "Morning Briefing",
      "Subagent Watch",
    ]);
  });

  it("exposes ui_render and ui_update in Trigger runs, persists Surfaces in the Trigger Thread, and keeps run cards and notifications working", async () => {
    const daemon = await startDaemon({
      replies: [
        fauxAssistantMessage(
          fauxToolCall("ui_render", {
            surfaceId: "surf-briefing",
            root: "root-card",
            components: [
              { id: "root-card", component: "Card", title: "Morning Briefing", child: "col" },
              { id: "col", component: "Column", children: ["summary", "todo-check"] },
              { id: "summary", component: "Text", text: "2 meetings today." },
              {
                id: "todo-check",
                component: "Checkbox",
                label: "Review Q4 roadmap",
                path: "reviewed",
              },
            ],
            dataModel: { reviewed: false },
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          fauxToolCall("ui_update", {
            surfaceId: "surf-briefing",
            components: [
              { id: "root-card", component: "Card", title: "Morning Briefing", child: "col" },
              { id: "col", component: "Column", children: ["summary", "todo-check", "status"] },
              {
                id: "summary",
                component: "Text",
                text: "2 meetings today, 1 urgent.",
              },
              {
                id: "todo-check",
                component: "Checkbox",
                label: "Review Q4 roadmap",
                path: "reviewed",
              },
              { id: "status", component: "Badge", text: "Updated" },
            ],
            dataModel: { urgency: "high" },
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          fauxToolCall("notify", {
            title: "Briefing ready",
            text: "2 meetings today, 1 urgent.",
          }),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Morning Briefing ready."),
      ],
    });

    const briefing = await daemon.create({
      name: "Morning Briefing",
      notify: "agent",
      postInMainChat: true,
    });

    // Subscribe to the Trigger Thread live before starting the run.
    const sub = await daemon.subscribeThread(briefing.threadId);
    const { ws, inbox } = sub;

    await daemon.call("POST", `/auth/triggers/${briefing.id}/run`);
    const [run] = await daemon.finished(briefing.id);
    expect(run?.status).toBe("done");
    expect(run !== undefined ? daemon.profiles.store.triggers.noticeOf(run.id) : undefined).toEqual(
      {
        title: "Briefing ready",
        text: "2 meetings today, 1 urgent.",
      },
    );

    // Trigger prompt mentions ui_render and ui_update as available read tools.
    expect(daemon.asked[0]).toContain("ui_render");
    expect(daemon.asked[0]).toContain("ui_update");

    // Trigger Thread streamed the Surface live and contains merged ui_render + ui_update state.
    const surfaceDelta = await until(
      () => inbox.find((m) => m.type === "delta" && m.event.kind === "surface"),
      "surfaceDelta",
    );
    expect(surfaceDelta).toBeDefined();

    const triggerSnapshot = await daemon.openThread(briefing.threadId);
    expect(triggerSnapshot.messages.some((m) => m.triggerRun?.runId === run?.id)).toBe(true);
    const surfaces = triggerSnapshot.messages.filter((m) => m.surface !== undefined);
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]?.surface).toMatchObject({
      surfaceId: "surf-briefing",
      dataModel: { reviewed: false, urgency: "high" },
    });
    expect(surfaces[0]?.surface?.components.some((c) => c.id === "status")).toBe(true);
    expect(triggerSnapshot.messages.some((m) => m.text === "Morning Briefing ready.")).toBe(true);

    // Main Thread trigger card still posts as specified in #171.
    const mainSnapshot = await daemon.openThread(DEFAULT_MAIN_THREAD_ID);
    expect(mainSnapshot.messages.some((m) => m.triggerCard?.triggerId === briefing.id)).toBe(true);

    // Trigger Thread stays read-only for surface_action submissions too.
    ws.send(
      JSON.stringify(
        createSurfaceActionMessage({
          threadId: briefing.threadId,
          requestId: "trigger-surface-action-1",
          surfaceId: "surf-briefing",
          actionName: "noop",
          dataModel: {},
        }),
      ),
    );
    const actionErr = await until(() => inbox.find((m) => m.type === "error"), "actionErr");
    expect(actionErr).toMatchObject({ code: "invalid_state" });
    sub.close();
    await daemon.close();

    // Surface persists across daemon restart in the Trigger Thread.
    const reopened = await startDaemon({ dir: daemon.dir });
    const persisted = await reopened.openThread(briefing.threadId);
    expect(persisted.messages.filter((m) => m.surface !== undefined)).toHaveLength(1);
    expect(persisted.messages.find((m) => m.surface !== undefined)?.surface).toMatchObject({
      surfaceId: "surf-briefing",
      dataModel: { reviewed: false, urgency: "high" },
    });
  }, 15_000);
});
