import type { IncomingMessage, ServerResponse } from "node:http";
import { VoiceProviderSelectRequestSchema, VoiceProviderTestRequestSchema } from "@alfred/protocol";
import { readJson, voiceAccount } from "./profile-http.ts";
import { OWNER_ID } from "./agent-config.ts";
import type { ProfileStore } from "./profiles.ts";
import { VoiceProviderStateError, type VoiceProviderRegistry } from "./voice-providers.ts";

export function isVoiceProviderPath(path: string): boolean {
  return path === "/voice/providers" || path.startsWith("/voice/providers/");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/**
 * Authenticated HTTP boundary for inspecting, testing, switching, and rolling back
 * local voice engines without revealing host endpoints or credentials.
 */
export function voiceProvidersHttp(store: ProfileStore, registry: VoiceProviderRegistry) {
  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    const signedIn = voiceAccount(store, req, res);
    if (signedIn === undefined) return;
    const isOwner = signedIn.account.id === OWNER_ID;
    const method = req.method ?? "GET";

    if (method === "GET" && path === "/voice/providers") {
      sendJson(res, 200, registry.list(isOwner));
      return;
    }

    if (!isOwner) {
      sendJson(res, 403, { error: "owner_required" });
      return;
    }

    try {
      if (method === "POST" && path === "/voice/providers/select") {
        const body = await readJson(req, 4096);
        const parsed = VoiceProviderSelectRequestSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        sendJson(res, 200, registry.select(parsed.data.providerId));
        return;
      }

      if (method === "POST" && path === "/voice/providers/rollback") {
        sendJson(res, 200, registry.rollback());
        return;
      }

      if (method === "POST" && path === "/voice/providers/test") {
        const body = await readJson(req, 4096);
        const parsed = VoiceProviderTestRequestSchema.safeParse(body ?? {});
        if (!parsed.success) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        const testInput = {
          ...(parsed.data.providerId === undefined ? {} : { providerId: parsed.data.providerId }),
          ...(parsed.data.language === undefined ? {} : { language: parsed.data.language }),
          ...(parsed.data.prompt === undefined ? {} : { prompt: parsed.data.prompt }),
        };
        sendJson(res, 200, await registry.testExchange(testInput));
        return;
      }
    } catch (error) {
      if (error instanceof VoiceProviderStateError) {
        sendJson(res, error.status, {
          error: error.code,
          message: error.message,
          fallbackAvailable: error.fallbackProviderId !== null,
          fallbackProviderId: error.fallbackProviderId,
        });
        return;
      }
      throw error;
    }

    sendJson(res, 404, { error: "not_found" });
  };
}
