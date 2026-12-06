import type { IncomingMessage } from "node:http";
import { ProfileSessionTokenSchema, PushRegistrationSchema } from "@alfred/protocol";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

async function readJson(req: IncomingMessage, maxBytes = 4096): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return undefined;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * `/auth/push`: the signed-in device turns notifications on or off, and keeps its subscription
 * current on launch. Everything is scoped to the device's own sign-in session.
 */
export function pushHttp(store: ProfileStore, publicKey: () => string) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const parsed = ProfileSessionTokenSchema.safeParse(req.headers.authorization?.slice(7));
    const token =
      req.headers.authorization?.startsWith("Bearer ") === true && parsed.success
        ? parsed.data
        : "";
    const identity = store.identity(token);
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    const subscriptions = store.pushSubscriptions;
    const status = () => ({ publicKey: publicKey(), enabled: subscriptions.enabled(token) });

    if (req.method === "GET" && path === "/auth/push") {
      reply(200, status());
      return;
    }
    if (req.method !== "POST") {
      reply(404, { error: "not_found" });
      return;
    }
    if (path === "/auth/push/disable") {
      subscriptions.disable(token);
      reply(200, status());
      return;
    }
    if (path !== "/auth/push/enable" && path !== "/auth/push/refresh") {
      reply(404, { error: "not_found" });
      return;
    }
    const registration = PushRegistrationSchema.safeParse(await readJson(req));
    if (!registration.success) {
      reply(400, { error: "invalid_push_subscription" });
      return;
    }
    if (path === "/auth/push/enable") {
      subscriptions.enable(token, identity.id, registration.data);
    } else {
      subscriptions.refresh(token, identity.id, registration.data);
    }
    reply(200, status());
  };
}
