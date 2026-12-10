import type { AttachmentRef } from "@alfred/protocol";
import { toRef, type AttachmentStore } from "./attachments.ts";

/** An Attachment a call refers to, with the content hash its Approval is pinned to. */
export interface PinnedAttachment {
  ref: AttachmentRef;
  sha256: string;
}

const ATTACHMENT_ID = /att_[A-Za-z0-9_-]{8,64}/g;

function stringsIn(value: unknown, found: string[]): void {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, found);
  else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) stringsIn(item, found);
  }
}

/**
 * The Profile's Attachments a Tool call's arguments name, by id or as an Environment path
 * (`/attachments/<id>/<name>`), sorted by id. Ids the Profile doesn't have are not Attachments.
 */
export function attachmentsReferredTo(
  store: AttachmentStore,
  profileId: string,
  args: unknown,
): PinnedAttachment[] {
  const strings: string[] = [];
  stringsIn(args, strings);
  const ids = new Set(strings.flatMap((text) => text.match(ATTACHMENT_ID) ?? []));
  return [...ids].sort().flatMap((id) => {
    const attachment = store.get(profileId, id);
    return attachment === undefined ? [] : [{ ref: toRef(attachment), sha256: attachment.sha256 }];
  });
}
