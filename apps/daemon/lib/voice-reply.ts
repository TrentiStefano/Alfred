import type { IncomingMessage, ServerResponse } from "node:http";
import { detect } from "tinyld";
import type { ProfileAccess } from "./profiles.ts";
import { bearerToken, readJson } from "./profile-http.ts";
import { localServiceUrl } from "./local-service-url.ts";

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_INPUT_CHARACTERS = 12_000;

export function createVoiceReply(synthesisUrl: string, profiles: ProfileAccess) {
  const synthesis = localServiceUrl(synthesisUrl, "http:", "The speech synthesizer");
  const synthesizing = new Set<string>();

  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("access-control-allow-origin", "*");
    const status = (code: number) => res.writeHead(code).end();
    const token = bearerToken(req);
    const account = profiles.store.authenticate(token);
    if (account === undefined || account.temporary !== 0) {
      status(401);
      return;
    }

    const request = await readJson(req, 2048);
    if (
      request === null ||
      typeof request !== "object" ||
      !("requestId" in request) ||
      typeof request.requestId !== "string" ||
      request.requestId.length === 0 ||
      request.requestId.length > 200 ||
      !("language" in request) ||
      (request.language !== "en" && request.language !== "it" && request.language !== "auto")
    ) {
      status(400);
      return;
    }

    const runtime = await profiles.runtimeFor(account.id);
    const thread = await runtime.getSnapshot();
    const ownerIndex = thread.messages.findLastIndex((message) => message.role === "owner");
    const latest = thread.messages[ownerIndex];
    if (latest?.requestId !== request.requestId) {
      status(
        thread.messages.some((message) => message.requestId === request.requestId) ? 409 : 202,
      );
      return;
    }
    if (thread.status === "streaming" || thread.approvals?.length) {
      status(202);
      return;
    }
    const reply = thread.messages
      .slice(ownerIndex + 1)
      .findLast((message) => message.role === "agent");
    if (reply === undefined || reply.status === "streaming") {
      status(202);
      return;
    }
    if (reply.status !== "complete") {
      status(422);
      return;
    }
    const input = reply.text.trim();
    if (!input) {
      status(204);
      return;
    }
    if (input.length > MAX_INPUT_CHARACTERS) {
      status(413);
      return;
    }
    if (synthesizing.has(account.id)) {
      status(429);
      return;
    }

    const fallbackLanguage =
      "fallbackLanguage" in request && request.fallbackLanguage === "it" ? "it" : "en";
    const language =
      request.language === "auto"
        ? detect(input, { only: ["it", "en"] }) || fallbackLanguage
        : request.language;
    const aborted = new AbortController();
    res.once("close", () => {
      aborted.abort();
    });
    synthesizing.add(account.id);
    try {
      const audio = await fetch(synthesis, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input, language, response_format: "wav" }),
        redirect: "error",
        signal: AbortSignal.any([aborted.signal, AbortSignal.timeout(45_000)]),
      });
      if (
        !audio.ok ||
        audio.body === null ||
        audio.headers.get("content-type")?.split(";")[0] !== "audio/wav"
      ) {
        await audio.body?.cancel();
        status(503);
        return;
      }
      const reader = audio.body.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const chunk: unknown = next.value;
        if (!(chunk instanceof Uint8Array)) {
          await reader.cancel();
          status(503);
          return;
        }
        bytes += chunk.byteLength;
        if (bytes > MAX_AUDIO_BYTES) {
          await reader.cancel();
          status(503);
          return;
        }
        chunks.push(chunk);
      }
      if (profiles.store.authenticate(token)?.id !== account.id) {
        status(401);
        return;
      }
      res.writeHead(200, { "content-type": "audio/wav", "content-length": bytes });
      res.end(Buffer.concat(chunks));
    } catch {
      if (!res.destroyed) status(503);
    } finally {
      synthesizing.delete(account.id);
    }
  };
}
