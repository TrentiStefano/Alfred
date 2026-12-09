import {
  createDecipheriv,
  createECDH,
  createHmac,
  randomBytes,
  createPublicKey,
  verify,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  DeclarativePushSchema,
  ProfileSessionSchema,
  PushStatusSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  applePushEndpoints,
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  rotateVapidKeys,
  startApprovalNotifications,
  startDaemonServer,
  vapidKeySource,
  type DaemonServer,
  type VapidKeys,
} from "../index.ts";

const OWNER_PASSWORD = "example-push-owner-password";
const APP_ORIGIN = "https://alfred-dev.example.ts.net";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** A stand-in for Apple's push service: records each push and answers with `status`. */
async function startPushService(status: () => number) {
  const received: Received[] = [];
  const waiters: ((push: Received) => void)[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const push = { path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) };
      res.writeHead(status()).end();
      const waiter = waiters.shift();
      if (waiter === undefined) received.push(push);
      else waiter(push);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: (device: string) => `http://127.0.0.1:${String(port)}/push/${device}`,
    received,
    next: () =>
      received.length > 0
        ? Promise.resolve(received.shift() as Received)
        : new Promise<Received>((resolve) => waiters.push(resolve)),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A device's push keys, as a browser creates them for a subscription. */
function newDevice() {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    /** Decrypt an `aes128gcm` push body (RFC 8291) the way the device would. */
    decrypt(body: Buffer): string {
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
      expect(plain.at(-1)).toBe(2);
      return plain.subarray(0, plain.length - 1).toString("utf8");
    },
  };
}

function waitFor(ws: WebSocket, match: (m: DaemonMessage) => boolean): Promise<DaemonMessage> {
  return new Promise((resolve) => {
    const onMessage = (data: Buffer) => {
      const message = parseDaemonMessage(JSON.parse(data.toString("utf8")));
      if (match(message)) {
        ws.off("message", onMessage);
        resolve(message);
      }
    };
    ws.on("message", onMessage);
  });
}

describe("iPhone notifications for Approvals", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(
    options: {
      pushStatus?: () => number;
      /** The clock Approvals expire and remind by. */
      clock?: { now: number };
      retryDelaysMs?: number[];
    } = {},
  ) {
    const pushStatus = options.pushStatus ?? (() => 201);
    const { clock } = options;
    const dir = mkdtempSync(join(tmpdir(), "alfred-push-"));
    dirs.push(dir);
    const keyPath = join(dir, "secrets", "vapid.json");
    const vapid: () => VapidKeys = vapidKeySource(keyPath, "mailto:owner@example.invalid");
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("alfred_save_note", { text: "Buy stamps" }, { id: "push-call" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Waiting."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, _owner, profileId, store) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        }),
      clock === undefined ? {} : { now: () => clock.now },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const notifiedWaiters: ((devices: number) => void)[] = [];
    const sentWaiters: ((status: number) => void)[] = [];
    const gaveUpWaiters: (() => void)[] = [];
    let reminders = 0;
    let stopNotifier: () => void = () => undefined;
    /** Starts the daemon's notifier, as the daemon does on every start. */
    const startNotifier = () => {
      stopNotifier = startApprovalNotifications({
        approvals: profiles.store.approvals,
        subscriptions: profiles.store.pushSubscriptions,
        keys: vapid,
        ...(clock === undefined ? {} : { now: () => clock.now }),
        ...(options.retryDelaysMs === undefined ? {} : { retryDelaysMs: options.retryDelaysMs }),
        onNotified: (_approval, devices, notice) => {
          if (notice === "reminder") reminders += 1;
          else notifiedWaiters.shift()?.(devices);
        },
        onSent: (_endpoint, status) => sentWaiters.shift()?.(status),
        onGaveUp: () => gaveUpWaiters.shift()?.(),
      });
    };
    startNotifier();
    const server: DaemonServer = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      pushPublicKey: () => vapid().publicKey,
      pushEndpoints: (endpoint) => endpoint.hostname === "127.0.0.1",
    });
    const push = await startPushService(pushStatus);
    closers.push(
      () => server.close(),
      () => {
        stopNotifier();
      },
      () => push.close(),
    );
    const origin = `http://127.0.0.1:${String(server.port)}`;

    async function signIn(): Promise<string> {
      const response = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
      });
      return ProfileSessionSchema.parse(await response.json()).token;
    }
    async function call(token: string, path: string, body?: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined && path === "/auth/push" ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, json: await response.json() };
    }
    /** Ask the Agent to save a note, which parks the call and creates an Approval. */
    async function parkApproval(token: string) {
      const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws`);
      closers.push(() => {
        ws.close();
      });
      await new Promise((resolve) => ws.once("open", resolve));
      ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
      await waitFor(ws, (m) => m.type === "snapshot");
      ws.send(
        JSON.stringify(
          createSubmitMessage({
            threadId: DEFAULT_MAIN_THREAD_ID,
            requestId: `req-${String(Date.now())}`,
            text: "Save a note",
          }),
        ),
      );
      const parked = await waitFor(ws, (m) => m.type === "delta" && m.event.kind === "approval");
      if (parked.type !== "delta" || parked.event.kind !== "approval")
        throw new Error("no Approval");
      return { ws, approval: parked.event.approval };
    }
    const rotate = () => {
      rotateVapidKeys(keyPath, "mailto:owner@example.invalid");
      profiles.store.pushSubscriptions.clear();
    };
    return {
      push,
      store: profiles.store,
      /** Stops the notifier and starts a new one, as a daemon restart would. */
      restartNotifier: () => {
        stopNotifier();
        startNotifier();
      },
      /** How many reminders every notifier so far has sent. */
      reminders: () => reminders,
      /** Resolves when a device could not be reached after every retry. */
      nextGaveUp: () => new Promise<void>((resolve) => gaveUpWaiters.push(resolve)),
      signIn,
      call,
      parkApproval,
      rotate,
      vapid,
      /** Resolves with how many devices the next new Approval is sent to. */
      nextNotified: () => new Promise<number>((resolve) => notifiedWaiters.push(resolve)),
      /** Resolves with the push service's answer to the next notification. */
      nextSent: () => new Promise<number>((resolve) => sentWaiters.push(resolve)),
    };
  }

  it("sends an encrypted notification with no details that opens the Approval", async () => {
    const daemon = await startDaemon();
    const device = newDevice();
    const token = await daemon.signIn();

    const before = PushStatusSchema.parse((await daemon.call(token, "/auth/push")).json);
    expect(before).toEqual({ publicKey: daemon.vapid().publicKey, enabled: false });
    const registration = {
      endpoint: daemon.push.url("phone"),
      keys: device.keys,
      appOrigin: APP_ORIGIN,
    };
    const enabled = await daemon.call(token, "/auth/push/enable", registration);
    expect(enabled.json).toMatchObject({ enabled: true });

    await daemon.parkApproval(token);
    const push = await daemon.push.next();

    expect(push.path).toBe("/push/phone");
    expect(push.headers["content-encoding"]).toBe("aes128gcm");
    expect(push.headers.urgency).toBe("high");
    expect(Number(push.headers.ttl)).toBeGreaterThan(7 * 24 * 60 * 60 - 60);
    expect(Number(push.headers.ttl)).toBeLessThanOrEqual(7 * 24 * 60 * 60);
    expect(push.headers.topic).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(push.body.length).toBeLessThan(4096);

    const authorization = String(push.headers.authorization);
    const [, jwt, key] = /^vapid t=([^,]+), k=(.+)$/.exec(authorization) ?? [];
    expect(key).toBe(daemon.vapid().publicKey);
    const [header, claims, signature] = (jwt ?? "").split(".");
    const publicKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: Buffer.from(key ?? "", "base64url")
          .subarray(1, 33)
          .toString("base64url"),
        y: Buffer.from(key ?? "", "base64url")
          .subarray(33)
          .toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${header ?? ""}.${claims ?? ""}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature ?? "", "base64url"),
      ),
    ).toBe(true);
    expect(JSON.parse(Buffer.from(claims ?? "", "base64url").toString())).toMatchObject({
      aud: new URL(daemon.push.url("phone")).origin,
      sub: "mailto:owner@example.invalid",
    });

    const plain = device.decrypt(push.body);
    expect(plain).not.toContain("Buy stamps");
    const raw: unknown = JSON.parse(plain);
    // WebKit reads the badge from the top level only; inside `notification` it is ignored.
    expect(raw).toMatchObject({ app_badge: "1" });
    expect(raw).not.toHaveProperty("notification.app_badge");
    const message = DeclarativePushSchema.parse(raw);
    expect(message.notification.title).toBe("Alfred needs your Approval");
    expect(message.notification.body).toBe("Alfred wants to: Save a note");
    expect(message.notification.navigate).toMatch(
      new RegExp(`^${APP_ORIGIN}/approvals/apv-[0-9a-f-]+$`),
    );
  });

  it("names the Agent by the name the Profile gave it", async () => {
    const daemon = await startDaemon();
    const device = newDevice();
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: device.keys,
      appOrigin: APP_ORIGIN,
    });
    const renamed = await daemon.call(token, "/auth/agents/main/appearance", {
      name: "Jeeves",
      avatarId: "solo",
      ink: "black",
    });
    expect(renamed.status).toBe(200);

    const { approval } = await daemon.parkApproval(token);
    expect(approval.agentName).toBe("Jeeves");
    const message = DeclarativePushSchema.parse(
      JSON.parse(device.decrypt((await daemon.push.next()).body)),
    );
    expect(message.notification.body).toBe("Jeeves wants to: Save a note");
  });

  it("notifies only sessions that enabled it, and not after sign-out", async () => {
    const daemon = await startDaemon();
    const phone = await daemon.signIn();
    await daemon.call(phone, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });
    const desktop = await daemon.signIn();
    const refreshed = await daemon.call(desktop, "/auth/push/refresh", {
      endpoint: daemon.push.url("desktop"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });
    expect(refreshed.json).toMatchObject({ enabled: false });

    expect((await daemon.call(phone, "/auth/sign-out", {})).status).toBe(200);
    const notified = daemon.nextNotified();
    await daemon.parkApproval(desktop);
    expect(await notified).toBe(0);
    expect(daemon.push.received).toEqual([]);
  });

  it.each([404, 410])(
    "forgets a subscription the push service answers %i for, without retrying",
    async (gone) => {
      const daemon = await startDaemon({ pushStatus: () => gone, retryDelaysMs: [1, 1] });
      const token = await daemon.signIn();
      await daemon.call(token, "/auth/push/enable", {
        endpoint: daemon.push.url("gone"),
        keys: newDevice().keys,
        appOrigin: APP_ORIGIN,
      });

      const sent = daemon.nextSent();
      await daemon.parkApproval(token);
      expect(await sent).toBe(gone);
      expect((await daemon.call(token, "/auth/push")).json).toMatchObject({ enabled: false });
      expect(daemon.push.received).toHaveLength(1);
    },
  );

  it("retries a failed send with backoff until the push service takes it", async () => {
    const answers = [500, 503, 201];
    const daemon = await startDaemon({
      pushStatus: () => answers.shift() ?? 201,
      retryDelaysMs: [1, 1, 1],
    });
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });

    const sent = daemon.nextSent();
    await daemon.parkApproval(token);
    expect(await sent).toBe(201);
    for (let attempt = 0; attempt < 3; attempt += 1) await daemon.push.next();
    expect(daemon.push.received).toEqual([]);
  });

  it("gives up after a bounded number of retries and keeps the Approval in the inbox", async () => {
    const daemon = await startDaemon({ pushStatus: () => 500, retryDelaysMs: [1, 1] });
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("down"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });

    const gaveUp = daemon.nextGaveUp();
    const { approval } = await daemon.parkApproval(token);
    await gaveUp;
    for (let attempt = 0; attempt < 3; attempt += 1) await daemon.push.next();
    expect(daemon.push.received).toEqual([]);
    expect(daemon.store.approvals.waiting("owner").map((a) => a.id)).toEqual([approval.id]);
    expect((await daemon.call(token, "/auth/push")).json).toMatchObject({ enabled: true });
  });

  it("reminds once a day before expiry, even across a restart", async () => {
    const clock = { now: Date.now() };
    const daemon = await startDaemon({ clock });
    const device = newDevice();
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: device.keys,
      appOrigin: APP_ORIGIN,
    });
    await daemon.parkApproval(token);
    await daemon.push.next();

    daemon.restartNotifier();
    expect(daemon.reminders()).toBe(0);

    clock.now += 6 * DAY + HOUR;
    daemon.restartNotifier();
    const reminder = await daemon.push.next();
    const raw: unknown = JSON.parse(device.decrypt(reminder.body));
    expect(raw).toMatchObject({ app_badge: "1" });
    expect(raw).not.toHaveProperty("notification.app_badge");
    const message = DeclarativePushSchema.parse(raw);
    expect(message.notification.title).toBe("Alfred still needs your Approval");
    expect(message.notification.body).toBe("Alfred wants to: Save a note. It expires in a day.");
    expect(Number(reminder.headers.ttl)).toBeLessThanOrEqual(DAY / 1000 - HOUR / 1000);

    daemon.restartNotifier();
    expect(daemon.reminders()).toBe(1);
    expect(daemon.push.received).toEqual([]);
  });

  it("sends no reminder for an Approval answered before then", async () => {
    const clock = { now: Date.now() };
    const daemon = await startDaemon({ clock });
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });
    const { ws, approval } = await daemon.parkApproval(token);
    await daemon.push.next();
    ws.send(
      JSON.stringify({
        type: "approval_decision",
        requestId: "req-answer-early",
        approvalId: approval.id,
        decision: "reject",
        digest: approval.digest,
      }),
    );
    await waitFor(
      ws,
      (m) =>
        m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "rejected",
    );

    clock.now += 6 * DAY + HOUR;
    daemon.restartNotifier();
    expect(daemon.reminders()).toBe(0);
    expect(daemon.push.received).toEqual([]);
  });

  it("rotating the keys turns every device's notifications off", async () => {
    const daemon = await startDaemon();
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("phone"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });
    const oldKey = daemon.vapid().publicKey;

    daemon.rotate();
    const status = PushStatusSchema.parse((await daemon.call(token, "/auth/push")).json);
    expect(status.enabled).toBe(false);
    expect(status.publicKey).not.toBe(oldKey);
    expect(
      (
        await daemon.call(token, "/auth/push/refresh", {
          endpoint: daemon.push.url("phone"),
          keys: newDevice().keys,
          appOrigin: APP_ORIGIN,
        })
      ).json,
    ).toMatchObject({ enabled: false });
  });

  it("sends only to Apple's push service by default", () => {
    expect(applePushEndpoints(new URL("https://web.push.apple.com/QOx-device"))).toBe(true);
    expect(applePushEndpoints(new URL("http://web.push.apple.com/QOx-device"))).toBe(false);
    expect(applePushEndpoints(new URL("https://push.apple.com.example.com/x"))).toBe(false);
    expect(applePushEndpoints(new URL("https://127.0.0.1:4040/x"))).toBe(false);
  });

  it("rejects registrations that are not a push subscription for an app origin", async () => {
    const daemon = await startDaemon();
    const token = await daemon.signIn();
    const device = newDevice();
    for (const registration of [
      { endpoint: "ftp://push.example/x", keys: device.keys, appOrigin: APP_ORIGIN },
      { endpoint: "https://push.example.com/x", keys: device.keys, appOrigin: APP_ORIGIN },
      { endpoint: daemon.push.url("x"), keys: device.keys, appOrigin: "http://alfred.example.com" },
      {
        endpoint: daemon.push.url("x"),
        keys: { ...device.keys, auth: "short" },
        appOrigin: APP_ORIGIN,
      },
      { endpoint: daemon.push.url("x"), keys: device.keys, appOrigin: `${APP_ORIGIN}/path` },
    ]) {
      expect((await daemon.call(token, "/auth/push/enable", registration)).status).toBe(400);
    }
    expect((await daemon.call("", "/auth/push")).status).toBe(401);
  });
});
