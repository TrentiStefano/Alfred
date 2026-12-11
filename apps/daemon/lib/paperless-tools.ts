import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, int, obj, opt, str, arr, type Schema } from "@earendil-works/pi-schema";
import {
  AttachmentRefSchema,
  MAX_ATTACHMENT_BYTES,
  type AttachmentRef,
  type RemoteConnectorConfig,
} from "@alfred/protocol";
import { AttachmentRefusalError } from "./attachments.ts";
import type { CatalogTool } from "./tool-catalog.ts";

/** The name the pinned Paperless MCP server announces when connecting. */
export const PAPERLESS_SERVER_NAME = "paperless-mcp";

/** The server's own Tools these two build on. */
const UPLOAD_TOOL = "upload_document";
const DOWNLOAD_TOOL = "download_document";

/** The two Alfred-owned Tools, named like a Connector Tool: `<connector id>_<name>`. */
export const SAVE_ATTACHMENT_NAME = "save_attachment";
export const ATTACH_DOCUMENT_NAME = "attach_document";

/** Whether a Tool of this name may have made Attachments: a Paperless document fetched into one. */
export function isAttachDocumentTool(toolName: string): boolean {
  return toolName.endsWith(`_${ATTACH_DOCUMENT_NAME}`);
}

/** How a Connector Tool is called: the server's Tool name and arguments, its text back. */
export type ConnectorCall = (tool: string, args: Record<string, unknown>) => Promise<string>;

/** What the Alfred-owned Tools need of the Attachments store, for one Agent. */
export interface ConnectorAttachments {
  /** An Attachment the Agent may read, by id: its name and bytes. */
  read(id: string): { name: string; bytes: Buffer } | undefined;
  /**
   * Store a file as a new Attachment in the Thread of `conversationId`; refuses, with an
   * `AttachmentRefusalError`, a file that is too large or of a type Alfred can't read.
   * `mediaTypeHint` is what the server says the file is.
   */
  create(
    conversationId: string,
    name: string,
    bytes: Buffer,
    mediaTypeHint: string,
  ): Promise<AttachmentRef>;
}

function serverOffers(
  serverName: string | undefined,
  serverTools: readonly string[],
  tool: string,
) {
  return serverName === PAPERLESS_SERVER_NAME && serverTools.includes(tool);
}

/**
 * The Alfred-owned Tools a Paperless Connector adds to its server's: filing an Attachment (`write`)
 * and fetching a document into the Thread (`read`). Each exists only when the server offers the
 * Tool it builds on. Their Risk levels are Alfred's own, so they never need classifying.
 */
export function paperlessCatalogTools(
  config: RemoteConnectorConfig,
  serverName: string | undefined,
  serverTools: readonly string[],
  nameOf: (tool: string) => string,
): CatalogTool[] {
  const source = { kind: "connector" as const, name: config.name };
  const tools: CatalogTool[] = [];
  if (serverOffers(serverName, serverTools, UPLOAD_TOOL)) {
    tools.push({
      name: nameOf(SAVE_ATTACHMENT_NAME),
      label: "File an attachment",
      activityLabel: `${config.name}: Filing an attachment…`,
      risk: "write",
      source,
      fixedRisk: true,
    });
  }
  if (serverOffers(serverName, serverTools, DOWNLOAD_TOOL)) {
    tools.push({
      name: nameOf(ATTACH_DOCUMENT_NAME),
      label: "Fetch a document as an attachment",
      activityLabel: `${config.name}: Fetching a document…`,
      risk: "read",
      source,
      fixedRisk: true,
    });
  }
  return tools;
}

interface SaveArgs {
  attachmentId: string;
  title?: string;
  correspondent_name?: string;
  document_type_name?: string;
  tag_names?: string[];
}

interface AttachArgs {
  document_id: number;
  original?: boolean;
}

const textContent = (value: string) => [{ type: "text" as const, text: value }];
const errorResult = (message: string) => ({ output: textContent(message), isError: true });

/** What `download_document` answers: the file as base64, and the type the server gives it. */
function parseDownload(
  answer: string,
): { filename: string; contentType: string; base64: string } | undefined {
  try {
    const value = JSON.parse(answer) as Record<string, unknown>;
    const { filename, content_type: contentType, content_base64: base64 } = value;
    if (typeof filename !== "string" || typeof base64 !== "string") return undefined;
    return {
      filename,
      contentType: typeof contentType === "string" ? contentType : "application/octet-stream",
      base64,
    };
  } catch {
    return undefined;
  }
}

/**
 * The Pi extension with a Paperless Connector's two Alfred-owned Tools. The daemon moves the bytes
 * between the Attachments store and the server, so the model never handles base64.
 */
export function paperlessExtension(
  config: RemoteConnectorConfig,
  serverName: string | undefined,
  serverTools: readonly string[],
  call: ConnectorCall,
  attachments: ConnectorAttachments,
  nameOf: (tool: string) => string,
  fence: (text: string) => string,
) {
  const registrations: (
    ToolRegistration<Schema<SaveArgs>> | ToolRegistration<Schema<AttachArgs>>
  )[] = [];

  if (serverOffers(serverName, serverTools, UPLOAD_TOOL)) {
    registrations.push({
      name: nameOf(SAVE_ATTACHMENT_NAME),
      description: `${config.name}: file one of the Profile's attachments (a photo or file in the Thread) into Paperless as a new document. Give the attachment's id; optionally a title, correspondent, document type and tag names. Needs Approval. Risk level: write.`,
      parameters: obj({
        attachmentId: str({ minLength: 1, maxLength: 80 }),
        title: opt(str({ minLength: 1, maxLength: 128 })),
        correspondent_name: opt(str({ minLength: 1, maxLength: 128 })),
        document_type_name: opt(str({ minLength: 1, maxLength: 128 })),
        tag_names: opt(arr(str({ minLength: 1, maxLength: 128 }))),
      }),
      replay: "unsafe",
      execute: async (args: SaveArgs) => {
        const file = attachments.read(args.attachmentId);
        if (file === undefined) return errorResult("That attachment isn't available to you.");
        const answer = await call(UPLOAD_TOOL, {
          filename: file.name,
          content_base64: file.bytes.toString("base64"),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.correspondent_name === undefined
            ? {}
            : { correspondent_name: args.correspondent_name }),
          ...(args.document_type_name === undefined
            ? {}
            : { document_type_name: args.document_type_name }),
          ...(args.tag_names === undefined ? {} : { tag_names: args.tag_names }),
        });
        return { output: textContent(fence(answer)) };
      },
    });
  }

  if (serverOffers(serverName, serverTools, DOWNLOAD_TOOL)) {
    registrations.push({
      name: nameOf(ATTACH_DOCUMENT_NAME),
      description: `${config.name}: bring a Paperless document into the Thread as an attachment the Profile can open. Give the document's id; set original to get the file as first uploaded. At most 10 MB. Risk level: read.`,
      parameters: obj({ document_id: int({ minimum: 1 }), original: opt(bool()) }),
      replay: "unsafe",
      execute: async (args: AttachArgs, api: { conversationId: unknown }) => {
        const answer = await call(DOWNLOAD_TOOL, {
          document_id: args.document_id,
          ...(args.original === undefined ? {} : { original: args.original }),
        });
        const file = parseDownload(answer);
        if (file === undefined) {
          return errorResult(`${config.name} sent back something Alfred can't read.`);
        }
        // The size the server states is not trusted: the bytes received decide.
        const bytes = Buffer.from(file.base64, "base64");
        if (bytes.length > MAX_ATTACHMENT_BYTES) {
          return errorResult(
            `That document is ${String(Math.ceil(bytes.length / (1024 * 1024)))} MB; attachments can be at most 10 MB.`,
          );
        }
        try {
          const ref = await attachments.create(
            String(api.conversationId),
            file.filename,
            bytes,
            file.contentType,
          );
          return {
            output: textContent(
              `Fetched document ${String(args.document_id)} as attachment ${ref.id}. It shows in your reply. ${fence(`${ref.name}, ${String(ref.size)} bytes`)}`,
            ),
            details: { attachments: [AttachmentRefSchema.parse(ref)] },
          };
        } catch (error) {
          if (error instanceof AttachmentRefusalError) return errorResult(error.message);
          throw error;
        }
      },
    });
  }

  if (registrations.length === 0) return undefined;
  return defineExtension({
    name: `connector-${config.id}-attachments`,
    tools: registrations,
  });
}
