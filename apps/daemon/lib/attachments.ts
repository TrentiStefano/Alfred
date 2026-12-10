import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type Attachment,
  type AttachmentKind,
  type AttachmentRef,
  type AttachmentRefusalCode,
  type AttachmentSource,
} from "@alfred/protocol";
import { profileDir } from "./agent-config.ts";
import {
  CANNOT_READ_FILE,
  MAX_ATTACHMENT_TEXT_CHARS,
  PDF_WITHOUT_TEXT,
  readFile,
} from "./attachment-text.ts";

/** Why an Attachment was refused, in words the Chat composer can show as they are. */
export class AttachmentRefusalError extends Error {
  readonly code: AttachmentRefusalCode;

  constructor(code: AttachmentRefusalCode, message: string) {
    super(message);
    this.name = "AttachmentRefusalError";
    this.code = code;
  }
}

export const MODEL_CANNOT_SEE_IMAGES = "This Agent's model can't see images";

/** An Attachment as the store keeps it: what the Profile sees, plus its content hash. */
export interface StoredAttachment extends Attachment {
  sha256: string;
}

export interface NewAttachment {
  name: string;
  /** What the sender says it is; the store trusts the bytes, not this. */
  mediaType: string;
  bytes: Buffer;
  source: AttachmentSource;
  agentId?: string;
  threadId?: string;
}

/** What one message's Attachments add to the model's turn, and what the Thread shows of them. */
export interface MessageAttachments {
  refs: AttachmentRef[];
  content: (TextContent | ImageContent)[];
  hasImages: boolean;
}

interface Row {
  profile_id: string;
  id: string;
  name: string;
  kind: string;
  media_type: string;
  size: number;
  sha256: string;
  created_at: string;
  source: string;
  agent_id: string | null;
  thread_id: string | null;
  removed: number;
  /** A file's readable text, capped; null for photos. */
  text: string | null;
  truncated: number;
}

/** Photo formats every model that takes images accepts, recognised by their first bytes. */
function photoMediaType(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

/** A file name safe to show and to use inside an Environment: no folders, no control characters. */
function cleanName(name: string, fallback: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const trimmed = base
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, 255);
  return trimmed.length > 0 ? trimmed : fallback;
}

function newId(): string {
  return `att_${randomBytes(12).toString("base64url")}`;
}

function toAttachment(row: Row): StoredAttachment {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as AttachmentKind,
    mediaType: row.media_type,
    size: row.size,
    ...(row.removed !== 0 ? { removed: true } : {}),
    createdAt: row.created_at,
    source: row.source as AttachmentSource,
    ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
    ...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
    sha256: row.sha256,
  };
}

function toRef(attachment: StoredAttachment): AttachmentRef {
  return {
    id: attachment.id,
    name: attachment.name,
    kind: attachment.kind,
    mediaType: attachment.mediaType,
    size: attachment.size,
    ...(attachment.removed === true ? { removed: true } : {}),
  };
}

export interface AttachmentStoreOptions {
  now?: () => number;
}

/**
 * Every Profile's Attachments: records in one SQLite file in the data directory, bytes in the
 * Profile's own directory. Every read names the Profile, so one Profile never reaches another's.
 */
export function openAttachments(dataDir: string, options: AttachmentStoreOptions = {}) {
  const now = options.now ?? Date.now;
  const path = join(dataDir, "attachments.sqlite");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS attachments (
      profile_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
      media_type TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL, source TEXT NOT NULL, agent_id TEXT, thread_id TEXT,
      removed INTEGER NOT NULL DEFAULT 0,
      text TEXT, truncated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (profile_id, id)
    );
  `);
  const columns = (db.prepare("PRAGMA table_info(attachments)").all() as { name: string }[]).map(
    (column) => column.name,
  );
  if (!columns.includes("text")) db.exec("ALTER TABLE attachments ADD COLUMN text TEXT");
  if (!columns.includes("truncated")) {
    db.exec("ALTER TABLE attachments ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0");
  }

  function bytesPath(profileId: string, id: string): string {
    return join(profileDir(dataDir, profileId), "attachments", id);
  }

  function get(profileId: string, id: string): StoredAttachment | undefined {
    const row = db
      .prepare("SELECT * FROM attachments WHERE profile_id = ? AND id = ?")
      .get(profileId, id) as Row | undefined;
    return row === undefined ? undefined : toAttachment(row);
  }

  function bytes(profileId: string, id: string): Buffer | undefined {
    const attachment = get(profileId, id);
    if (attachment === undefined || attachment.removed === true) return undefined;
    try {
      return readFileSync(bytesPath(profileId, id));
    } catch {
      return undefined;
    }
  }

  return {
    /** Store a new Attachment, or refuse it with words the person can act on. */
    async add(profileId: string, input: NewAttachment): Promise<StoredAttachment> {
      if (input.bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new AttachmentRefusalError("too_large", "Attachments can be at most 10 MB.");
      }
      const photoType = photoMediaType(input.bytes);
      let mediaType = photoType;
      let text: string | null = null;
      let truncated = false;
      if (photoType === undefined) {
        const file = await readFile(input.name, input.bytes);
        if (file === "no_text") throw new AttachmentRefusalError("no_text", PDF_WITHOUT_TEXT);
        if (file === "unsupported_type") {
          throw new AttachmentRefusalError("unsupported_type", CANNOT_READ_FILE);
        }
        mediaType = file.mediaType;
        text = file.text;
        truncated = file.truncated;
      }
      if (mediaType === undefined) {
        throw new AttachmentRefusalError("unsupported_type", CANNOT_READ_FILE);
      }
      const id = newId();
      const file = bytesPath(profileId, id);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, input.bytes, { mode: 0o600 });
      const row: Row = {
        profile_id: profileId,
        id,
        name: cleanName(input.name, photoType === undefined ? "file" : "photo"),
        kind: photoType === undefined ? "file" : "photo",
        media_type: mediaType,
        size: input.bytes.length,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
        created_at: new Date(now()).toISOString(),
        source: input.source,
        agent_id: input.agentId ?? null,
        thread_id: input.threadId ?? null,
        removed: 0,
        text,
        truncated: truncated ? 1 : 0,
      };
      db.prepare(
        `INSERT INTO attachments
         (profile_id, id, name, kind, media_type, size, sha256, created_at, source, agent_id, thread_id, removed, text, truncated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.profile_id,
        row.id,
        row.name,
        row.kind,
        row.media_type,
        row.size,
        row.sha256,
        row.created_at,
        row.source,
        row.agent_id,
        row.thread_id,
        row.removed,
        row.text,
        row.truncated,
      );
      return toAttachment(row);
    },

    get,
    bytes,

    /** The Profile's Attachments, newest first, removed ones left out. */
    list(profileId: string): StoredAttachment[] {
      return (
        db
          .prepare(
            "SELECT * FROM attachments WHERE profile_id = ? AND removed = 0 ORDER BY created_at DESC, id",
          )
          .all(profileId) as unknown as Row[]
      ).map(toAttachment);
    },

    /**
     * What one message's Attachments put in front of the model, in the order they were sent:
     * photos as images. Refuses ids the Profile doesn't have, or removed ones.
     */
    forMessage(profileId: string, ids: readonly string[]): MessageAttachments {
      if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        throw new AttachmentRefusalError(
          "too_many",
          `A message can carry at most ${String(MAX_ATTACHMENTS_PER_MESSAGE)} attachments.`,
        );
      }
      const refs: AttachmentRef[] = [];
      const content: (TextContent | ImageContent)[] = [];
      for (const id of new Set(ids)) {
        const attachment = get(profileId, id);
        const data = attachment === undefined ? undefined : bytes(profileId, id);
        if (attachment === undefined || data === undefined) {
          throw new AttachmentRefusalError("not_found", "An attachment is no longer available.");
        }
        refs.push(toRef(attachment));
        if (attachment.kind === "file") {
          const row = db
            .prepare("SELECT text, truncated FROM attachments WHERE profile_id = ? AND id = ?")
            .get(profileId, id) as Pick<Row, "text" | "truncated"> | undefined;
          const note =
            row?.truncated === 1
              ? `\n[The text was cut at ${MAX_ATTACHMENT_TEXT_CHARS.toLocaleString("en-US")} characters.]`
              : "";
          content.push({
            type: "text",
            text: `[Attachment ${id}: ${attachment.name}]\n${row?.text ?? ""}${note}`,
          });
        } else {
          content.push({
            type: "image",
            data: data.toString("base64"),
            mimeType: attachment.mediaType,
          });
        }
      }
      return { refs, content, hasImages: content.some((block) => block.type === "image") };
    },

    /** Mark an Attachment removed and delete its bytes; old messages show it as removed. */
    remove(profileId: string, id: string): boolean {
      const changed =
        db
          .prepare(
            "UPDATE attachments SET removed = 1 WHERE profile_id = ? AND id = ? AND removed = 0",
          )
          .run(profileId, id).changes === 1;
      if (changed) rmSync(bytesPath(profileId, id), { force: true });
      return changed;
    },

    close(): void {
      db.close();
    },
  };
}

export type AttachmentStore = ReturnType<typeof openAttachments>;
