import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { AttachmentRefSchema, type AttachmentRef } from "@alfred/protocol";
import { environmentPathOf } from "./attachment-mount.ts";
import {
  AttachmentRefusalError,
  MODEL_CANNOT_SEE_IMAGES,
  toRef,
  type AttachmentFilter,
  type AttachmentReader,
  type AttachmentStore,
  type StoredAttachment,
} from "./attachments.ts";

export const ATTACHMENTS_LIST_TOOL_NAME = "attachments_list";
export const ATTACHMENT_READ_TOOL_NAME = "attachment_read";
export const ATTACHMENT_CREATE_TOOL_NAME = "attachment_create";

/** The names an Agent may give text it writes: the types the store reads as text. */
const TEXT_NAME = /\.(txt|md|markdown|csv|json)$/i;

interface CreateArgs {
  path?: string;
  name?: string;
  text?: string;
}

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
  /** The Thread the conversation of a call serves, for the Attachments it creates. */
  threadOf?: (conversationId: string) => string | undefined,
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

  const create = {
    name: ATTACHMENT_CREATE_TOOL_NAME,
    description:
      "Create an attachment the Profile sees in your reply: either a file from your Environment (give its path), or text you write (give a name ending in .txt, .md, .markdown, .csv or .json, and the text). At most 10 MB. Risk level: read.",
    parameters: obj({
      path: opt(str({ minLength: 1, maxLength: 4096 })),
      name: opt(str({ minLength: 1, maxLength: 255 })),
      text: opt(str()),
    }),
    risk: "read" as const,
    execute: async (args: CreateArgs, api: ToolExecutionApi, context: Context) => {
      const failure = (message: string) => ({ output: text(message), isError: true });
      let name: string;
      let bytes: Buffer;
      // A file from the Environment may be of any type; text must be of a readable one.
      let anyType = false;
      if (args.path !== undefined) {
        if (api.env === undefined) {
          return failure("You have no Environment to read a file from; give a name and text.");
        }
        const file = await api.env.readBinaryFile(args.path, context);
        if (!file.ok) return failure(`Could not read ${args.path}: ${file.error.message}`);
        name = posix.basename(args.path);
        bytes = Buffer.from(file.value);
        anyType = true;
      } else if (args.name !== undefined && args.text !== undefined) {
        if (!TEXT_NAME.test(args.name)) {
          return failure(
            "An attachment from text needs a name ending in .txt, .md, .markdown, .csv or .json.",
          );
        }
        name = args.name;
        bytes = Buffer.from(args.text, "utf8");
      } else {
        return failure("Give either a path, or a name and text.");
      }
      try {
        const threadId = threadOf?.(String(api.conversationId));
        const stored = await attachments.add(profileId, {
          name,
          mediaType: "application/octet-stream",
          bytes,
          source: "agent",
          agentId: reader.agentId,
          anyType,
          ...(threadId !== undefined ? { threadId } : {}),
        });
        const ref = toRef(stored);
        return {
          output: text(`Created attachment ${stored.id}: ${stored.name}. It shows in your reply.`),
          details: { attachments: [ref] },
        };
      } catch (error) {
        if (error instanceof AttachmentRefusalError) return failure(error.message);
        throw error;
      }
    },
  } satisfies ToolRegistration<Schema<CreateArgs>> & { risk: RiskLevel };

  return defineExtension({ name: "alfred_attachments", tools: [list, read, create] });
}

/** The Attachments an `attachment_create` result's details say it made. */
export function createdAttachmentsOf(details: unknown): AttachmentRef[] | undefined {
  if (typeof details !== "object" || details === null || !("attachments" in details)) {
    return undefined;
  }
  const parsed = AttachmentRefSchema.array().min(1).safeParse(details.attachments);
  return parsed.success ? parsed.data : undefined;
}
