import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ProfileSessionSchema,
  TriggerRunSchema,
  TriggerRunsListSchema,
  TriggerSchema,
  TriggersListSchema,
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

async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (value === undefined) throw new Error("condition not reached yet");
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
    } = {},
  ) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), "alfred-triggers-"));
    if (options.dir === undefined) dirs.push(dir);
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
          approvals: { store: store.approvals, profileId },
        }),
      { triggers: { clock, timeZone: options.timeZone ?? "UTC" } },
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
      call,
      openThread,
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
          const runs = (await this.runs(triggerId)).filter((run) => run.status !== "running");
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
});
