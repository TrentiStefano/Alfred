import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { environmentPathOf } from "./attachment-mount.ts";
import {
  MODEL_CANNOT_SEE_IMAGES,
  type AttachmentFilter,
  type AttachmentReader,
  type AttachmentStore,
  type StoredAttachment,
} from "./attachments.ts";

export const ATTACHMENTS_LIST_TOOL_NAME = "attachments_list";
export const ATTACHMENT_READ_TOOL_NAME = "attachment_read";

const NOT_AVAILABLE = "That attachment isn't available to you.";

interface ListArgs {
  name?: string;
  mediaType?: string;
  from?: string;
  to?: string;
  threadId?: string;
}

function describe(attachment: StoredAttachment, inEnvironment: boolean): string {
  const thread = attachment.threadId === undefined ? "" : `, Thread ${attachment.threadId}`;
  const path = inEnvironment ? `, in your Environment at ${environmentPathOf(attachment)}` : "";
  return `${attachment.id}: ${attachment.name} (${attachment.mediaType}, ${String(attachment.size)} bytes, ${attachment.createdAt}${thread}${path})`;
}

const text = (value: string) => [{ type: "text" as const, text: value }];

/**
 * The read-only Tools every Agent gets over its Profile's Attachments: list them and read one.
 * What an Agent may see is the store's one access rule; `seesImages` says whether its model takes
 * a photo as an image right now.
 */
export function createAttachmentTools(
  attachments: AttachmentStore,
  profileId: string,
  reader: AttachmentReader,
  seesImages: () => boolean,
  /** Whether the Agent has an Environment, where its Attachments are files too. */
  inEnvironment = false,
) {
  const list = {
    name: ATTACHMENTS_LIST_TOOL_NAME,
    description:
      "List the photos and files you can read, newest first. Narrow by part of the name, the start of the media type (such as image/ or application/pdf), an ISO date range, or a Thread. Risk level: read.",
    parameters: obj({
      name: opt(str({ minLength: 1, maxLength: 255 })),
      mediaType: opt(str({ minLength: 1, maxLength: 100 })),
      from: opt(str({ minLength: 1, maxLength: 40 })),
      to: opt(str({ minLength: 1, maxLength: 40 })),
      threadId: opt(str({ minLength: 1, maxLength: 200 })),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: (args: ListArgs) => {
      const filter: AttachmentFilter = {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.mediaType !== undefined ? { mediaType: args.mediaType } : {}),
        ...(args.from !== undefined ? { from: args.from } : {}),
        ...(args.to !== undefined ? { to: args.to } : {}),
        ...(args.threadId !== undefined ? { threadId: args.threadId } : {}),
      };
      const found = attachments.listFor(profileId, reader, filter);
      return Promise.resolve({
        output: text(
          found.length === 0
            ? "No attachments match."
            : found.map((attachment) => describe(attachment, inEnvironment)).join("\n"),
        ),
      });
    },
  } satisfies ToolRegistration<Schema<ListArgs>> & { risk: RiskLevel };

  const read = {
    name: ATTACHMENT_READ_TOOL_NAME,
    description:
      "Read one attachment by its id: a file's text, or a photo as an image. Risk level: read.",
    parameters: obj({ id: str({ minLength: 1, maxLength: 80 }) }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: ({ id }: { id: string }) => {
      const found = attachments.readFor(profileId, reader, id);
      if (found === undefined) {
        return Promise.resolve({ output: text(NOT_AVAILABLE), isError: true });
      }
      if (found.content.type === "image" && !seesImages()) {
        return Promise.resolve({ output: text(MODEL_CANNOT_SEE_IMAGES), isError: true });
      }
      return Promise.resolve({
        output:
          found.content.type === "image"
            ? [
                { type: "text" as const, text: `[Attachment ${id}: ${found.attachment.name}]` },
                found.content,
              ]
            : [found.content],
      });
    },
  } satisfies ToolRegistration<Schema<{ id: string }>> & { risk: RiskLevel };

  return defineExtension({ name: "alfred_attachments", tools: [list, read] });
}
