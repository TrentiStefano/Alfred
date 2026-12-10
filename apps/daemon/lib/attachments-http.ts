import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AttachmentSchema,
  MAX_ATTACHMENT_BYTES,
  type Attachment,
  type AttachmentList,
} from "@alfred/protocol";
import {
  AttachmentRefusalError,
  type AttachmentStore,
  type StoredAttachment,
} from "./attachments.ts";
import { bearerToken } from "./profile-http.ts";
import type { ProfileStore } from "./profiles.ts";

const ATTACHMENT_PATH = /^\/auth\/attachments\/(att_[A-Za-z0-9_-]{8,64})$/;

export function isAttachmentsPath(path: string): boolean {
  return path === "/auth/attachments" || ATTACHMENT_PATH.test(path);
}

/** What the Profile sees of a stored Attachment: everything but its content hash. */
function shown(attachment: StoredAttachment): Attachment {
  const fields = Object.entries(attachment).filter(([key]) => key !== "sha256");
  return AttachmentSchema.parse(Object.fromEntries(fields));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}

/** The request body, or `undefined` once it passes `maxBytes`. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `/auth/attachments`: the signed-in Profile uploads a photo or file (`POST`, raw bytes, `?name=`
 * and optional `?threadId=`), lists its Attachments, and fetches one's bytes. A Profile reaches
 * only its own Attachments: another Profile's id answers 404, the Owner's included.
 */
export function attachmentsHttp(store: ProfileStore, attachments: AttachmentStore) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://daemon.invalid");
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const profileId = identity.id;

    if (url.pathname === "/auth/attachments") {
      if (req.method === "GET") {
        const list: AttachmentList = { attachments: attachments.list(profileId).map(shown) };
        sendJson(res, 200, list);
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const body = await readBody(req, MAX_ATTACHMENT_BYTES);
      if (body === undefined) {
        sendJson(res, 413, { error: "too_large", message: "Attachments can be at most 10 MB." });
        return;
      }
      const threadId = url.searchParams.get("threadId");
      try {
        const added = await attachments.add(profileId, {
          name: url.searchParams.get("name") ?? "",
          mediaType: req.headers["content-type"] ?? "application/octet-stream",
          bytes: body,
          source: "person",
          ...(threadId !== null && threadId.length > 0 ? { threadId } : {}),
        });
        sendJson(res, 201, shown(added));
      } catch (error) {
        if (!(error instanceof AttachmentRefusalError)) throw error;
        sendJson(res, error.code === "too_large" ? 413 : 415, {
          error: error.code,
          message: error.message,
        });
      }
      return;
    }

    const id = ATTACHMENT_PATH.exec(url.pathname)?.[1];
    if (req.method === "DELETE") {
      if (id === undefined || !attachments.remove(profileId, id)) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      res.writeHead(204, { "access-control-allow-origin": "*", "cache-control": "no-store" });
      res.end();
      return;
    }
    const attachment = id === undefined ? undefined : attachments.get(profileId, id);
    const data = id === undefined ? undefined : attachments.bytes(profileId, id);
    if (req.method !== "GET" || attachment === undefined || data === undefined) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    res.writeHead(200, {
      "access-control-allow-origin": "*",
      // The bytes behind an id never change, so devices may keep them.
      "cache-control": "private, max-age=31536000, immutable",
      "content-type": attachment.mediaType,
      "content-length": String(data.length),
      "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      "x-content-type-options": "nosniff",
    });
    res.end(data);
  };
}
