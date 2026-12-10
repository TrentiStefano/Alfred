import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentReader, AttachmentStore, StoredAttachment } from "./attachments.ts";

/** Where an Environment sees the Attachments its Agent may read, one folder per Attachment. */
export const ENVIRONMENT_ATTACHMENTS_DIR = "/attachments";

/** The stable path of an Attachment inside an Environment: its id, then its original name. */
export function environmentPathOf(attachment: Pick<StoredAttachment, "id" | "name">): string {
  return `${ENVIRONMENT_ATTACHMENTS_DIR}/${attachment.id}/${attachment.name}`;
}

/**
 * Make the host folder `dir`, mounted read-only into the Agent's Environment, hold exactly the
 * Attachments `reader` may read, as `<id>/<name>`. Others, and removed ones, disappear. The mount
 * is read-only; bytes are hard-linked from the store when the filesystem allows, copied otherwise.
 */
export function syncAttachmentMount(
  dir: string,
  attachments: AttachmentStore,
  profileId: string,
  reader: AttachmentReader,
): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const wanted = new Map(
    attachments.listFor(profileId, reader).map((attachment) => [attachment.id, attachment]),
  );
  for (const entry of readdirSync(dir)) {
    if (!wanted.has(entry)) rmSync(join(dir, entry), { recursive: true, force: true });
  }
  for (const attachment of wanted.values()) {
    const target = join(dir, attachment.id, attachment.name);
    if (existsSync(target)) continue;
    const source = attachments.pathOf(profileId, attachment.id);
    if (source === undefined) continue;
    mkdirSync(join(dir, attachment.id), { recursive: true, mode: 0o700 });
    try {
      linkSync(source, target);
    } catch {
      copyFileSync(source, target);
    }
  }
}
