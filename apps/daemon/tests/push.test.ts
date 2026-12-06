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

describe("iPhone notifications for new Approvals", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(pushStatus: () => number = () => 201) {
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
    const profiles = openProfileRuntimes(dir, (sqlitePath, _owner, profileId, store) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const notifiedWaiters: ((devices: number) => void)[] = [];
    const sentWaiters: ((status: number) => void)[] = [];
    const stop = startApprovalNotifications({
      approvals: profiles.store.approvals,
      subscriptions: profiles.store.pushSubscriptions,
      keys: vapid,
      onNotified: (_approval, devices) => notifiedWaiters.shift()?.(devices),
      onSent: (_endpoint, status) => sentWaiters.shift()?.(status),
    });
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
      stop,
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
    async function parkApproval(token: string): Promise<void> {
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
      await waitFor(ws, (m) => m.type === "delta" && m.event.kind === "approval");
    }
    const rotate = () => {
      rotateVapidKeys(keyPath, "mailto:owner@example.invalid");
      profiles.store.pushSubscriptions.clear();
    };
    return {
      push,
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
    const message = DeclarativePushSchema.parse(JSON.parse(plain));
    expect(message.notification.title).toBe("Alfred needs your Approval");
    expect(message.notification.body).toBe("Alfred wants to: Save a note");
    expect(message.notification.navigate).toMatch(
      new RegExp(`^${APP_ORIGIN}/approvals/apv-[0-9a-f-]+$`),
    );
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

  it("forgets a subscription the push service says is gone", async () => {
    const daemon = await startDaemon(() => 410);
    const token = await daemon.signIn();
    await daemon.call(token, "/auth/push/enable", {
      endpoint: daemon.push.url("gone"),
      keys: newDevice().keys,
      appOrigin: APP_ORIGIN,
    });

    const sent = daemon.nextSent();
    await daemon.parkApproval(token);
    expect(await sent).toBe(410);
    expect((await daemon.call(token, "/auth/push")).json).toMatchObject({ enabled: false });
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
