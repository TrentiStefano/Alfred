import { createDecipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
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
  DeclarativePushSchema,
  ProfileSessionSchema,
  TriggerRunsListSchema,
  TriggerSchema,
  TriggersListSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
  type DeclarativePush,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  startTriggerNotifications,
  vapidKeySource,
  type ConnectorClock,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-notify-owner-password";
const APP_ORIGIN = "https://alfred-dev.example.ts.net";
const HOUR = 60 * 60_000;
/** 2026-03-02T06:00:00Z. */
const START = Date.UTC(2026, 2, 2, 6, 0, 0);

/** A clock that never fires its timers: these tests start every run with "Run now". */
function frozenClock(): ConnectorClock {
  let nextId = 1;
  return {
    now: () => START + HOUR,
    setTimeout() {
      const id = nextId;
      nextId += 1;
      return id;
    },
    clearTimeout() {
      // Nothing was scheduled.
    },
  };
}

/** A clock the test jumps ahead in one step: the timers due by then fire at once, late. */
function jumpClock(): ConnectorClock & { jump(ms: number): void } {
  let now = START + HOUR;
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
    jump(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
    },
  };
}

interface Received {
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A stand-in for Apple's push service that records each push. */
async function startPushService() {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${String(port)}/push/phone`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A device's push keys, and the way it decrypts an `aes128gcm` push body (RFC 8291). */
function newDevice() {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    decrypt(body: Buffer): DeclarativePush {
      const salt = body.subarray(0, 16);
      const idLength = body.readUInt8(20);
      const serverKey = body.subarray(21, 21 + idLength);
      const sealed = body.subarray(21 + idLength);
      const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
      const shared = ecdh.computeSecret(serverKey);
      const prkKey = hmac(auth, shared);
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, serverKey]);
      const ikm = hmac(prkKey, Buffer.concat([info, Buffer.from([1])]));
      const prk = hmac(salt, ikm);
      const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
      const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
      const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const plain = Buffer.concat([
        decipher.update(sealed.subarray(0, sealed.length - 16)),
        decipher.final(),
      ]);
      return DeclarativePushSchema.parse(
        JSON.parse(plain.subarray(0, plain.length - 1).toString("utf8")),
      );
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

describe("Trigger notifications", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(replies: FauxResponseStep[], clock: ConnectorClock = frozenClock()) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-trigger-notify-"));
    dirs.push(dir);
    const toolsSeen: string[][] = [];
    const chatResult: string[] = [];
    const settled: string[] = [];
    let runsStarted = 0;
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(
      replies.map((step) =>
        typeof step === "function"
          ? step
          : (context: AiContext) => {
              toolsSeen.push((context.tools ?? []).map((tool) => tool.name));
              return step;
            },
      ),
    );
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
          approvals: { store: store.approvals, profileId },
          triggerNotices: (threadId, title, text) =>
            store.triggers.recordNotice(profileId, threadId, title, text),
        }),
      { triggers: { clock, timeZone: "UTC" } },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const push = await startPushService();
    closers.push(() => push.close());
    const vapid = vapidKeySource(
      join(dir, "secrets", "vapid.json"),
      "mailto:owner@example.invalid",
    );
    if (profiles.triggers === undefined) throw new Error("no scheduler");
    closers.push(
      startTriggerNotifications({
        scheduler: profiles.triggers,
        store: profiles.store.triggers,
        subscriptions: profiles.store.pushSubscriptions,
        keys: vapid,
        retryDelaysMs: [],
        onSettled: (runId) => settled.push(runId),
      }),
    );
    server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      pushPublicKey: () => vapid().publicKey,
      pushEndpoints: (endpoint) => endpoint.hostname === "127.0.0.1",
    });
    const port = server.port;
    const origin = `http://127.0.0.1:${String(port)}`;
    const token = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    ).token;
    async function call(method: string, path: string, body?: unknown) {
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
    const device = newDevice();
    await call("POST", "/auth/push/enable", {
      endpoint: push.url,
      keys: device.keys,
      appOrigin: APP_ORIGIN,
    });

    const triggerBody = {
      name: "Morning Briefing",
      agentId: "main",
      instructions: "Summarise today's calendar.",
      schedule: { kind: "daily", time: "07:30" },
    };
    return {
      call,
      triggerBody,
      push,
      toolsSeen,
      chatResult,
      async create(body: Record<string, unknown> = {}) {
        const { status, json } = await call("POST", "/auth/triggers", { ...triggerBody, ...body });
        expect(status).toBe(201);
        return TriggerSchema.parse(json);
      },
      /** Run it now and resolve with the run once it ended. */
      async runAndFinish(triggerId: string) {
        const before = TriggerRunsListSchema.parse(
          (await call("GET", `/auth/triggers/${triggerId}/runs`)).json,
        ).runs.length;
        runsStarted += 1;
        await call("POST", `/auth/triggers/${triggerId}/run`);
        return await until(async () => {
          const { json } = await call("GET", `/auth/triggers/${triggerId}/runs`);
          const runs = TriggerRunsListSchema.parse(json).runs;
          const [latest] = runs;
          return runs.length > before && latest?.status !== "running" ? latest : undefined;
        });
      },
      /** The pushes decrypted, once at least `count` arrived. */
      async pushes(count = 1) {
        await until(() => (push.received.length >= count ? true : undefined));
        return push.received.map((received) => ({
          message: device.decrypt(received.body).notification,
          topic: received.headers.topic,
        }));
      },
      /** Waits until every ended run's notification is settled, then says how many pushes arrived. */
      async quiet() {
        await until(() => (settled.length >= runsStarted ? true : undefined));
        return push.received.length;
      },
      async chat(text: string) {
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
        ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
        await until(() => inbox.find((message) => message.type === "snapshot"));
        ws.send(
          JSON.stringify(
            createSubmitMessage({ threadId: DEFAULT_MAIN_THREAD_ID, requestId: "chat-1", text }),
          ),
        );
        // The model was asked: the reply itself does not matter here.
        await until(() => (toolsSeen.length > 0 ? true : undefined));
      },
    };
  }

  it("defaults to always, hiding the content, and opens the Trigger's Thread", async () => {
    const daemon = await startDaemon([fauxAssistantMessage("Two meetings, one with the dentist.")]);
    const trigger = await daemon.create();
    expect(trigger).toMatchObject({ notify: "always", showContent: false });
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toBe("Morning Briefing is ready");
    expect(push?.message.navigate).toBe(`${APP_ORIGIN}/triggers/${trigger.id}`);
    expect(push?.topic).toBeTruthy();
  });

  it("gives each Trigger its own topic, apart from the other Triggers", async () => {
    const daemon = await startDaemon([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    const first = await daemon.create();
    const second = await daemon.create({ name: "Evening check" });
    await daemon.runAndFinish(first.id);
    await daemon.runAndFinish(second.id);
    const [a, b] = await daemon.pushes(2);
    expect(a?.topic).not.toBe(b?.topic);
  });

  it("shows the reply's start when Show the content is on, cut to the limit", async () => {
    const long = `Start of the reply. ${"More words. ".repeat(60)}`;
    const daemon = await startDaemon([fauxAssistantMessage(long)]);
    const trigger = await daemon.create({ showContent: true });
    expect(trigger.showContent).toBe(true);
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.body.startsWith("Start of the reply.")).toBe(true);
    expect(push?.message.body.length).toBeLessThanOrEqual(240);
  });

  it("with never, a finished run sends nothing", async () => {
    const daemon = await startDaemon([fauxAssistantMessage("Done.")]);
    const trigger = await daemon.create({ notify: "never" });
    await daemon.runAndFinish(trigger.id);
    expect(await daemon.quiet()).toBe(0);
  });

  it("with agent, sends only when the Agent called notify, with its title only by default", async () => {
    const daemon = await startDaemon([
      fauxAssistantMessage("Nothing to report."),
      fauxAssistantMessage(
        fauxToolCall("notify", { title: "Invoice due", text: "The electricity bill is due." }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Told you."),
    ]);
    const trigger = await daemon.create({ notify: "agent" });
    await daemon.runAndFinish(trigger.id);
    expect(await daemon.quiet()).toBe(0);
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toBe("Invoice due");
    expect(await daemon.quiet()).toBe(1);
  });

  it("carries the notify text when Show the content is on", async () => {
    const daemon = await startDaemon([
      fauxAssistantMessage(
        fauxToolCall("notify", { title: "Invoice due", text: "The electricity bill is due." }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Told you."),
    ]);
    const trigger = await daemon.create({ notify: "agent", showContent: true });
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.body).toBe("The electricity bill is due.");
  });

  it("notifies a failed run once with a plain reason, whatever the setting", async () => {
    const daemon = await startDaemon([
      () => {
        throw new Error("The model provider is unavailable.");
      },
    ]);
    const trigger = await daemon.create({ notify: "never" });
    const run = await daemon.runAndFinish(trigger.id);
    expect(run.status).toBe("failed");
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toContain("didn't run");
    expect(await daemon.quiet()).toBe(1);
  });

  it("notifies a missed due time once, whatever the setting, with its own text", async () => {
    const clock = jumpClock();
    const daemon = await startDaemon([], clock);
    const trigger = await daemon.create({ notify: "never" });
    // Alfred was off past 07:30 and more than 6 hours: the next check comes at 14:00.
    clock.jump(7 * HOUR);
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toBe(
      "Morning Briefing didn't run at 07:30 (Alfred was off). Open it to run now or skip.",
    );
    expect(push?.message.navigate).toBe(`${APP_ORIGIN}/triggers/${trigger.id}`);
    const runs = TriggerRunsListSchema.parse(
      (await daemon.call("GET", `/auth/triggers/${trigger.id}/runs`)).json,
    ).runs;
    expect(runs.map((run) => run.status)).toEqual(["missed"]);
    expect(await daemon.quiet()).toBe(1);
  });

  it("has no notify in chat: the call finds no Tool and notifies nobody", async () => {
    const daemon = await startDaemon([
      fauxAssistantMessage(fauxToolCall("notify", { title: "Hello" }, { id: "chat-notify" }), {
        stopReason: "toolUse",
      }),
      (context) => {
        const result = context.messages.find((message) => message.role === "toolResult");
        daemon.chatResult.push(
          result?.role === "toolResult" && result.isError
            ? "error"
            : result?.role === "toolResult"
              ? "ok"
              : "none",
        );
        return fauxAssistantMessage("Done.");
      },
    ]);
    await daemon.chat("Hello");
    await until(() => daemon.chatResult[0]);
    expect(daemon.chatResult).toEqual(["error"]);
    expect(await daemon.quiet()).toBe(0);
  });

  it("runs the Morning Briefing template: scheduled daily, pushed every time, content hidden", async () => {
    const daemon = await startDaemon([fauxAssistantMessage("Two meetings today, one to-do due.")]);
    // Exactly what the Add form sends for the template, with its defaults.
    const trigger = await daemon.create({
      instructions:
        "Prepare my morning Briefing. Cover today's calendar events, my open to-dos that are due or need attention, and any new documents since the last Briefing.",
      schedule: { kind: "daily", time: "07:30" },
      notify: "always",
      showContent: false,
    });
    expect(trigger).toMatchObject({
      schedule: { kind: "daily", time: "07:30" },
      notify: "always",
      showContent: false,
    });
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toBe("Morning Briefing is ready");
    expect(push?.message.body).not.toContain("meetings");
    expect(await daemon.quiet()).toBe(1);
  });

  it("runs the check-in template: every N hours, pushed only after the Agent calls notify", async () => {
    const daemon = await startDaemon([
      fauxAssistantMessage("Nothing needs attention."),
      fauxAssistantMessage(
        fauxToolCall("notify", { title: "Meeting soon", text: "A meeting starts in an hour." }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Told you."),
    ]);
    const trigger = await daemon.create({
      name: "Check-in",
      instructions:
        "Look at what my Connectors show right now. If something needs my attention soon, call the notify tool with one short message. If nothing does, do not call notify.",
      schedule: { kind: "hourly", every: 4 },
      notify: "agent",
      showContent: false,
    });
    expect(trigger).toMatchObject({
      schedule: { kind: "hourly", every: 4 },
      notify: "agent",
      showContent: false,
    });
    // The frozen clock is at 07:00 UTC: the next every-4-hours run is at 08:00.
    expect(trigger.nextRunAt).toBe(new Date(START + 2 * HOUR).toISOString());

    // A quiet run pushes nothing.
    await daemon.runAndFinish(trigger.id);
    expect(await daemon.quiet()).toBe(0);
    // The Agent calls notify, and only then does the Profile get a push.
    await daemon.runAndFinish(trigger.id);
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Check-in");
    expect(push?.message.body).toBe("Meeting soon");
    expect(await daemon.quiet()).toBe(1);
  });

  it("pauses a Trigger on its 13th run in an hour, notifies once and shows why", async () => {
    const daemon = await startDaemon(Array.from({ length: 12 }, () => fauxAssistantMessage("Ok.")));
    const trigger = await daemon.create({ notify: "never" });
    for (let run = 0; run < 12; run += 1) await daemon.runAndFinish(trigger.id);
    expect(await daemon.quiet()).toBe(0);

    const thirteenth = await daemon.call("POST", `/auth/triggers/${trigger.id}/run`);
    expect(thirteenth.status).toBe(409);
    expect(thirteenth.json).toEqual({ error: "paused" });
    const [push] = await daemon.pushes();
    expect(push?.message.title).toBe("Morning Briefing");
    expect(push?.message.body).toContain("paused");

    const listed = TriggersListSchema.parse((await daemon.call("GET", "/auth/triggers")).json);
    const shown = listed.triggers.find((item) => item.id === trigger.id);
    expect(shown?.paused).toBe(true);
    expect(shown?.pausedReason).toContain("more than 12 times in one hour");
    const runs = TriggerRunsListSchema.parse(
      (await daemon.call("GET", `/auth/triggers/${trigger.id}/runs`)).json,
    ).runs;
    expect(runs).toHaveLength(12);

    // A further attempt does not notify again, and resuming clears the reason.
    expect((await daemon.call("POST", `/auth/triggers/${trigger.id}/run`)).status).toBe(409);
    expect(daemon.push.received).toHaveLength(1);
    const resumed = TriggerSchema.parse(
      (await daemon.call("PATCH", `/auth/triggers/${trigger.id}`, { paused: false })).json,
    );
    expect(resumed.paused).toBe(false);
    expect(resumed.pausedReason).toBeUndefined();
  });

  it("refuses an unknown notify setting", async () => {
    const daemon = await startDaemon([]);
    const { status } = await daemon.call("POST", "/auth/triggers", {
      ...daemon.triggerBody,
      notify: "sometimes",
    });
    expect(status).toBe(400);
  });
});
