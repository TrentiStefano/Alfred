import {
  createECDH,
  createHash,
  createHmac,
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { DeclarativePush } from "@alfred/protocol";

/** Apple rejects larger push bodies (413), and one `aes128gcm` record holds 4096 bytes. */
const MAX_PUSH_BYTES = 4096;

/** A device's Web Push subscription, as `PushSubscription.toJSON()` gives it. */
export interface PushTarget {
  endpoint: string;
  /** base64url P-256 public key of the device (65 bytes, uncompressed). */
  p256dh: string;
  /** base64url 16-byte authentication secret. */
  auth: string;
}

/** The daemon's VAPID identity (RFC 8292). */
export interface VapidKeys {
  /** base64url uncompressed P-256 public key; the app subscribes with it. */
  publicKey: string;
  privateKey: KeyObject;
  /** `mailto:` or `https:` contact the push service may use. */
  subject: string;
}

interface StoredKeys {
  publicKey: string;
  privateKeyPem: string;
}

function rawPublicKey(privateKey: KeyObject): string {
  const jwk = privateKey.export({ format: "jwk" });
  const x = Buffer.from(String(jwk.x), "base64url");
  const y = Buffer.from(String(jwk.y), "base64url");
  return Buffer.concat([Buffer.from([4]), x, y]).toString("base64url");
}

function writeSecret(path: string, keys: StoredKeys): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Write beside it, then rename, so a crash never leaves a half-written key file.
  const pending = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(pending, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  renameSync(pending, path);
  try {
    chmodSync(dirname(path), 0o700);
    chmodSync(path, 0o600);
  } catch {
    // Windows has no POSIX modes; the data directory's own permissions apply.
  }
}

function generate(path: string): StoredKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keys = {
    publicKey: rawPublicKey(privateKey),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }),
  };
  writeSecret(path, keys);
  return keys;
}

function readStored(path: string): StoredKeys {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Partial<StoredKeys>).publicKey !== "string" ||
    typeof (parsed as Partial<StoredKeys>).privateKeyPem !== "string"
  ) {
    throw new Error(`${path} is not a VAPID key file. Rotate the push keys to replace it.`);
  }
  return parsed as StoredKeys;
}

function toKeys(stored: StoredKeys, subject: string): VapidKeys {
  return {
    publicKey: stored.publicKey,
    privateKey: createPrivateKey(stored.privateKeyPem),
    subject,
  };
}

/** Load the daemon's VAPID keys from `path`, creating them on first start. */
export function loadVapidKeys(path: string, subject: string): VapidKeys {
  return toKeys(existsSync(path) ? readStored(path) : generate(path), subject);
}

/** Replace the daemon's VAPID keys. Every existing subscription stops working. */
export function rotateVapidKeys(path: string, subject: string): VapidKeys {
  return toKeys(generate(path), subject);
}

/**
 * The daemon's current VAPID keys, re-read when the key file changes, so `rotate-push-keys` takes
 * effect in a running daemon without a restart.
 */
export function vapidKeySource(path: string, subject: string): () => VapidKeys {
  let keys = loadVapidKeys(path, subject);
  let version = statSync(path).mtimeMs;
  return () => {
    const current = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (current !== undefined && current !== version) {
      keys = loadVapidKeys(path, subject);
      version = current;
    }
    return keys;
  };
}
function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** Encrypt `payload` for `target` (RFC 8291, `aes128gcm`, one record). */
export function encryptPushPayload(payload: Buffer, target: PushTarget): Buffer {
  const deviceKey = Buffer.from(target.p256dh, "base64url");
  const authSecret = Buffer.from(target.auth, "base64url");
  const ecdh = createECDH("prime256v1");
  const serverKey = ecdh.generateKeys();
  const shared = ecdh.computeSecret(deviceKey);
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), deviceKey, serverKey]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const salt = randomBytes(16);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(serverKey.length, 20);
  return Buffer.concat([header, serverKey, body]);
}

/** The `Authorization` header for a push to `endpoint` (RFC 8292), valid for twelve hours. */
export function vapidAuthorization(keys: VapidKeys, endpoint: string, now = Date.now()): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: keys.subject,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: keys.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `vapid t=${unsigned}.${signature}, k=${keys.publicKey}`;
}

export interface PushMessage {
  /** Declarative Web Push JSON (iOS/iPadOS 18.4+), at most 4 KB once encrypted. */
  payload: DeclarativePush;
  ttlSeconds: number;
  urgency: "very-low" | "low" | "normal" | "high";
  /** Replaces an earlier undelivered message with the same topic. */
  topicKey: string;
}

/** A Topic header (RFC 8030): at most 32 URL-safe base64 characters, derived from `key`. */
export function pushTopic(key: string): string {
  return createHash("sha256").update(key).digest("base64url").slice(0, 32);
}

/** Send `message` to `target`. Resolves with the push service's status code. */
export async function sendPush(
  keys: VapidKeys,
  target: PushTarget,
  message: PushMessage,
): Promise<number> {
  const body = encryptPushPayload(Buffer.from(JSON.stringify(message.payload)), target);
  if (body.length > MAX_PUSH_BYTES) {
    throw new Error(`A push of ${String(body.length)} bytes exceeds the 4 KB limit.`);
  }
  const response = await fetch(target.endpoint, {
    signal: AbortSignal.timeout(10_000),
    method: "POST",
    headers: {
      authorization: vapidAuthorization(keys, target.endpoint),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(Math.max(0, Math.floor(message.ttlSeconds))),
      urgency: message.urgency,
      topic: pushTopic(message.topicKey),
    },
    body,
  });
  await response.arrayBuffer();
  return response.status;
}
