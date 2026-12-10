import { z } from "zod";

/** At most this many Attachments go out with one message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** The largest Attachment the daemon stores, in bytes. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const AttachmentIdSchema = z.string().regex(/^att_[A-Za-z0-9_-]{8,64}$/);

/** A photo reaches the model as an image; a file as its text. */
export const AttachmentKindSchema = z.enum(["photo", "file"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

/** What a Thread shows of an Attachment: enough to draw a thumbnail or a chip and fetch it. */
export const AttachmentRefSchema = z.strictObject({
  id: AttachmentIdSchema,
  name: z.string().min(1).max(255),
  kind: AttachmentKindSchema,
  mediaType: z.string().min(1).max(127),
  size: z.number().int().nonnegative(),
  /** The Attachment was removed from the Profile's store; old messages show "Removed". */
  removed: z.boolean().exactOptional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const AttachmentSourceSchema = z.enum(["person", "agent"]);
export type AttachmentSource = z.infer<typeof AttachmentSourceSchema>;

/** An Attachment as the Profile's store keeps it, as `/auth/attachments` returns it. */
export const AttachmentSchema = z.strictObject({
  ...AttachmentRefSchema.shape,
  createdAt: z.iso.datetime(),
  source: AttachmentSourceSchema,
  /** The Agent that created it, when `source` is `agent`. */
  agentId: z.string().min(1).exactOptional(),
  /** The Thread it was sent in, kept after that Thread is deleted. */
  threadId: z.string().min(1).exactOptional(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const AttachmentListSchema = z.strictObject({ attachments: z.array(AttachmentSchema) });
export type AttachmentList = z.infer<typeof AttachmentListSchema>;

/** Why the daemon refused a new Attachment, or a message with Attachments. */
export const AttachmentRefusalCodeSchema = z.enum([
  "too_large",
  "unsupported_type",
  "no_text",
  "too_many",
  "not_found",
  "model_cannot_see_images",
]);
export type AttachmentRefusalCode = z.infer<typeof AttachmentRefusalCodeSchema>;

export const AttachmentRefusalSchema = z.strictObject({
  error: AttachmentRefusalCodeSchema,
  message: z.string().min(1),
});
export type AttachmentRefusal = z.infer<typeof AttachmentRefusalSchema>;
