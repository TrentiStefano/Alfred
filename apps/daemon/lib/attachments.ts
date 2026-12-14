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
  /**
   * Keep a file Alfred can't read as it is, instead of refusing it: an Agent's file from its
   * Environment may be of any type.
   */
  anyType?: boolean;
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
  // Not "." or "..": an Environment shows the Attachment as <id>/<name>.
  return trimmed.length > 0 && !/^\.+$/.test(trimmed) ? trimmed : fallback;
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

export function toRef(attachment: StoredAttachment): AttachmentRef {
  return {
    id: attachment.id,
    name: attachment.name,
    kind: attachment.kind,
    mediaType: attachment.mediaType,
    size: attachment.size,
    ...(attachment.removed === true ? { removed: true } : {}),
  };
}

/** Who reads a Profile's Attachments: its Main Agent sees them all, a Subagent only its own. */
export interface AttachmentReader {
  agentId: string;
  isMain: boolean;
}

/** What an Agent can narrow `attachments_list` by. */
export interface AttachmentFilter {
  /** Part of the name, any case. */
  name?: string;
  /** The start of the media type, such as `image/` or `application/pdf`. */
  mediaType?: string;
  /** ISO dates; `to` is inclusive of that whole moment. */
  from?: string;
  to?: string;
  threadId?: string;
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
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachment_grants (
      profile_id TEXT NOT NULL, agent_id TEXT NOT NULL, attachment_id TEXT NOT NULL,
      PRIMARY KEY (profile_id, agent_id, attachment_id)
    );
  `);

  /**
   * The one access rule: the Main Agent reads every Attachment of its Profile; a Subagent reads
   * those granted to it (sent in its own Threads, or given by Delegation or Handoff) and those it
   * made itself. Removed Attachments are nobody's.
   */
  function canRead(profileId: string, reader: AttachmentReader, attachment: StoredAttachment) {
    if (attachment.removed === true) return false;
    if (reader.isMain || attachment.agentId === reader.agentId) return true;
    return (
      db
        .prepare(
          "SELECT 1 FROM attachment_grants WHERE profile_id = ? AND agent_id = ? AND attachment_id = ?",
        )
        .get(profileId, reader.agentId, attachment.id) !== undefined
    );
  }

  /** What one Attachment puts in front of a model: a photo as an image, a file as its text. */
  function contentOf(
    profileId: string,
    attachment: StoredAttachment,
    data: Buffer,
  ): TextContent | ImageContent {
    if (attachment.kind === "photo") {
      return { type: "image", data: data.toString("base64"), mimeType: attachment.mediaType };
    }
    const row = db
      .prepare("SELECT text, truncated FROM attachments WHERE profile_id = ? AND id = ?")
      .get(profileId, attachment.id) as Pick<Row, "text" | "truncated"> | undefined;
    const note =
      row?.truncated === 1
        ? `\n[The text was cut at ${MAX_ATTACHMENT_TEXT_CHARS.toLocaleString("en-US")} characters.]`
        : "";
    const header = `[Attachment ${attachment.id}: ${attachment.name}]`;
    return {
      type: "text",
      text:
        row?.text === null || row?.text === undefined
          ? `${header}\n[Alfred can't read this kind of file; it is kept as it is.]`
          : `${header}\n${row.text}${note}`,
    };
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

  const listeners = new Set<(profileId: string) => void>();
  const addedListeners = new Set<(profileId: string, attachment: StoredAttachment) => void>();
  function notify(profileId: string): void {
    for (const listener of listeners) listener(profileId);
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
        if (typeof file !== "string") {
          mediaType = file.mediaType;
          text = file.text;
          truncated = file.truncated;
        } else if (input.anyType === true) {
          mediaType = "application/octet-stream";
        } else if (file === "no_text") {
          throw new AttachmentRefusalError("no_text", PDF_WITHOUT_TEXT);
        } else {
          throw new AttachmentRefusalError("unsupported_type", CANNOT_READ_FILE);
        }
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
      notify(profileId);
      const added = toAttachment(row);
      for (const listener of addedListeners) listener(profileId, added);
      return added;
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
        content.push(contentOf(profileId, attachment, data));
      }
      return { refs, content, hasImages: content.some((block) => block.type === "image") };
    },

    /** Let a Subagent read these Attachments of its Profile from now on. */
    grant(profileId: string, agentId: string, ids: readonly string[]): void {
      const insert = db.prepare(
        "INSERT OR IGNORE INTO attachment_grants (profile_id, agent_id, attachment_id) VALUES (?, ?, ?)",
      );
      for (const id of ids) {
        if (get(profileId, id) !== undefined) insert.run(profileId, agentId, id);
      }
      notify(profileId);
    },

    /** The Attachments `reader` may read, newest first, narrowed by `filter`. */
    listFor(
      profileId: string,
      reader: AttachmentReader,
      filter: AttachmentFilter = {},
    ): StoredAttachment[] {
      const name = filter.name?.toLowerCase();
      return (
        db
          .prepare(
            "SELECT * FROM attachments WHERE profile_id = ? AND removed = 0 ORDER BY created_at DESC, id",
          )
          .all(profileId) as unknown as Row[]
      )
        .map(toAttachment)
        .filter(
          (attachment) =>
            canRead(profileId, reader, attachment) &&
            (name === undefined || attachment.name.toLowerCase().includes(name)) &&
            (filter.mediaType === undefined || attachment.mediaType.startsWith(filter.mediaType)) &&
            (filter.from === undefined || attachment.createdAt >= filter.from) &&
            (filter.to === undefined || attachment.createdAt <= filter.to) &&
            (filter.threadId === undefined || attachment.threadId === filter.threadId),
        );
    },

    /**
     * One Attachment as `reader` sees it, or `undefined` when it may not read it, it doesn't
     * exist, or it was removed: the three look the same, so a Subagent learns nothing of others'.
     */
    readFor(
      profileId: string,
      reader: AttachmentReader,
      id: string,
    ): { attachment: StoredAttachment; content: TextContent | ImageContent } | undefined {
      const attachment = get(profileId, id);
      if (attachment === undefined || !canRead(profileId, reader, attachment)) return undefined;
      const data = bytes(profileId, id);
      if (data === undefined) return undefined;
      return { attachment, content: contentOf(profileId, attachment, data) };
    },

    /**
     * One Attachment's name and raw bytes as `reader` may read them, or `undefined` under the same
     * rule as `readFor`: for Tools that hand a file to a System of record.
     */
    fileFor(
      profileId: string,
      reader: AttachmentReader,
      id: string,
    ): { attachment: StoredAttachment; bytes: Buffer } | undefined {
      const attachment = get(profileId, id);
      if (attachment === undefined || !canRead(profileId, reader, attachment)) return undefined;
      const data = bytes(profileId, id);
      return data === undefined ? undefined : { attachment, bytes: data };
    },

    /** Mark an Attachment removed and delete its bytes; old messages show it as removed. */
    remove(profileId: string, id: string): boolean {
      const changed =
        db
          .prepare(
            "UPDATE attachments SET removed = 1, text = NULL WHERE profile_id = ? AND id = ? AND removed = 0",
          )
          .run(profileId, id).changes === 1;
      if (changed) rmSync(bytesPath(profileId, id), { force: true });
      if (changed) notify(profileId);
      return changed;
    },

    /** Where an Attachment's bytes live on the host, or `undefined` once it is removed. */
    pathOf(profileId: string, id: string): string | undefined {
      const attachment = get(profileId, id);
      return attachment === undefined || attachment.removed === true
        ? undefined
        : bytesPath(profileId, id);
    },

    /** Call `listener` with the Profile whose Attachments or grants just changed. */
    onChange(listener: (profileId: string) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Call `listener` with each Attachment as it is added to a Profile's store. */
    onAdded(listener: (profileId: string, attachment: StoredAttachment) => void): () => void {
      addedListeners.add(listener);
      return () => addedListeners.delete(listener);
    },

    close(): void {
      db.close();
    },
  };
}

export type AttachmentStore = ReturnType<typeof openAttachments>;
