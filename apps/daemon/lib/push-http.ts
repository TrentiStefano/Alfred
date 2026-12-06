import type { IncomingMessage } from "node:http";
import { PushRegistrationSchema, type PushRegistration } from "@alfred/protocol";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Where the daemon may send pushes. Apple's push service by default, so a signed-in device can't
 * make the daemon post to arbitrary hosts; development adds loopback test endpoints.
 */
export type PushEndpointPolicy = (endpoint: URL) => boolean;

export const applePushEndpoints: PushEndpointPolicy = (endpoint) =>
  endpoint.protocol === "https:" && endpoint.hostname.endsWith(".push.apple.com");

/** The app must run over HTTPS on the tailnet, or on loopback during development. */
function allowedAppOrigin(origin: string): boolean {
  const url = new URL(origin);
  return url.protocol === "https:" || LOOPBACK.has(url.hostname);
}

function acceptable(registration: PushRegistration, endpoints: PushEndpointPolicy): boolean {
  return endpoints(new URL(registration.endpoint)) && allowedAppOrigin(registration.appOrigin);
}

/**
 * `/auth/push`: the signed-in device turns notifications on or off, and keeps its subscription
 * current on launch. Everything is scoped to the device's own sign-in session.
 */
export function pushHttp(
  store: ProfileStore,
  publicKey: () => string,
  endpoints: PushEndpointPolicy = applePushEndpoints,
) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const token = bearerToken(req);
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
    if (!registration.success || !acceptable(registration.data, endpoints)) {
      reply(400, { error: "invalid_push_subscription" });
      return;
    }
    if (path === "/auth/push/enable") {
      subscriptions.save(token, identity.id, registration.data);
    } else if (subscriptions.enabled(token)) {
      // Only a session that already enabled notifications is refreshed.
      subscriptions.save(token, identity.id, registration.data);
    }
    reply(200, status());
  };
}
