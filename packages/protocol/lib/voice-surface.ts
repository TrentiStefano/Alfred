import { z } from "zod";

/** A stable item id inside one Surface list: a row's own `id`, `#<index>` or a component id. */
export const VoiceSurfaceItemIdSchema = z.string().min(1).max(120);

/** Which kind of visible list a Surface view reports. */
export const VoiceSurfaceListKindSchema = z.enum(["table", "checklist", "chart"]);
export type VoiceSurfaceListKind = z.infer<typeof VoiceSurfaceListKindSchema>;

/**
 * One list the Profile can see on their device, such as a Table, the Checkboxes inside one
 * container or a Chart's points. `itemIds` are in the order they are displayed after sorting and
 * filtering, so "the second one" means `itemIds[1]`.
 */
export const VoiceSurfaceListViewSchema = z.strictObject({
  componentId: z.string().min(1).max(80),
  kind: VoiceSurfaceListKindSchema,
  itemIds: z.array(VoiceSurfaceItemIdSchema).max(200),
  /** The filter text typed into the list on this device. */
  filter: z.string().max(200).exactOptional(),
  /** The column this device sorts by. */
  sort: z.strictObject({ key: z.string().min(1).max(80), ascending: z.boolean() }).exactOptional(),
  /** Items the Profile selected on this device, in no particular order. */
  selectedIds: z.array(VoiceSurfaceItemIdSchema).max(200).default([]),
});
export type VoiceSurfaceListView = z.infer<typeof VoiceSurfaceListViewSchema>;

/** The tab a `Tabs` component shows on this device. */
export const VoiceSurfaceTabViewSchema = z.strictObject({
  componentId: z.string().min(1).max(80),
  index: z.number().int().nonnegative().max(1000),
  label: z.string().max(120),
});
export type VoiceSurfaceTabView = z.infer<typeof VoiceSurfaceTabViewSchema>;

/**
 * What one device shows of one Surface right now. It carries identity, the revision of the durable
 * Surface the device displays and the device's own view choices. It never carries field values or
 * drafts the Profile has typed: those stay on the device until deliberately submitted.
 */
export const VoiceSurfaceViewSchema = z.strictObject({
  surfaceId: z.string().min(1).max(80),
  /** Digest of the durable Surface the device renders (see the daemon's `surfaceRevision`). */
  revision: z.string().min(1).max(128),
  tabs: z.array(VoiceSurfaceTabViewSchema).max(20).default([]),
  lists: z.array(VoiceSurfaceListViewSchema).max(20).default([]),
});
export type VoiceSurfaceView = z.infer<typeof VoiceSurfaceViewSchema>;

/**
 * `surface_view` frame on the realtime voice socket: the device's current docked Surface, or
 * `null` when no Surface is visible (none yet, or the Profile dismissed it). Later `seq` replaces
 * earlier; the view is local to this call and device.
 */
export const VoiceSurfaceViewFrameSchema = z.strictObject({
  type: z.literal("surface_view"),
  seq: z.number().int().nonnegative(),
  shown: VoiceSurfaceViewSchema.nullable(),
});
export type VoiceSurfaceViewFrame = z.infer<typeof VoiceSurfaceViewFrameSchema>;
