import type { IncomingMessage } from "node:http";
import { isHostOrTailnetRequest } from "./peer-address.ts";
import { readJson } from "./profile-http.ts";
import { WEBHOOK_PATH_PREFIX, type TriggerWebhooks } from "./trigger-webhooks.ts";

type Reply = (status: number, payload: unknown) => void;

/** The largest body a webhook call may send. */
const MAX_BODY_BYTES = 64 * 1024;

/** The token a call carries: `Authorization: Bearer <token>`. */
function tokenOf(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") === true ? header.slice(7).trim() : undefined;
}

/**
 * `POST /hooks/triggers/:id` runs a webhook Trigger. Only the host and the tailnet may call it
 * (403 otherwise), and a missing or wrong token gets 401 before the body is read. The body is
 * never logged: nothing here writes it anywhere but into the run's items.
 */
export function triggerWebhookHttp(webhooks: TriggerWebhooks) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    if (!isHostOrTailnetRequest(req)) {
      reply(403, { error: "forbidden" });
      return;
    }
    const triggerId = path.slice(WEBHOOK_PATH_PREFIX.length);
    if (req.method !== "POST") {
      reply(405, { error: "method_not_allowed" });
      return;
    }
    if (triggerId === "" || triggerId.includes("/") || !webhooks.accepts(triggerId, tokenOf(req))) {
      reply(401, { error: "unauthorized" });
      return;
    }
    const length = Number(req.headers["content-length"] ?? "0");
    const hasBody = length > 0 || req.headers["transfer-encoding"] !== undefined;
    const payload = hasBody ? await readJson(req, MAX_BODY_BYTES) : null;
    if (payload === undefined) {
      reply(400, { error: "invalid_request" });
      return;
    }
    const outcome = await webhooks.receive(triggerId, payload);
    if (outcome === "started") reply(202, { accepted: true });
    else reply(409, { error: "not_running" });
  };
}
