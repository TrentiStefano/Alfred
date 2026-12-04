import { z } from "zod";

export const ShoppingListItemSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string().min(1),
  checked: z.boolean(),
});
export const ShoppingListAccessSchema = z.enum(["none", "view", "edit"]);
export const ShoppingListSummarySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(["shared", "private"]),
});
export const ShoppingListSchema = z.strictObject({
  enabled: z.boolean(),
  access: ShoppingListAccessSchema,
  pinned: z.boolean(),
  lists: z.array(ShoppingListSummarySchema),
  activeListId: z.string().nullable(),
  items: z.array(ShoppingListItemSchema),
});
export const ShoppingListSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  profiles: z.array(z.strictObject({ username: z.string(), access: ShoppingListAccessSchema })),
});
export const ShoppingListItemChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create_list"), name: z.string().trim().min(1).max(80) }),
  z.strictObject({ action: z.literal("select_list"), listId: z.string().min(1) }),
  z.strictObject({
    action: z.literal("add"),
    text: z.string().trim().min(1).max(200),
    listId: z.string().min(1).optional(),
  }),
  z.strictObject({
    action: z.literal("edit"),
    id: z.string().min(1),
    text: z.string().trim().min(1).max(200),
    listId: z.string().min(1).optional(),
  }),
  z.strictObject({
    action: z.literal("check"),
    id: z.string().min(1),
    checked: z.boolean(),
    listId: z.string().min(1).optional(),
  }),
  z.strictObject({
    action: z.literal("remove"),
    id: z.string().min(1),
    listId: z.string().min(1).optional(),
  }),
]);
export type ShoppingListItem = z.infer<typeof ShoppingListItemSchema>;
export type ShoppingListAccess = z.infer<typeof ShoppingListAccessSchema>;
export type ShoppingList = z.infer<typeof ShoppingListSchema>;
export type ShoppingListSettings = z.infer<typeof ShoppingListSettingsSchema>;
export type ShoppingListSummary = z.infer<typeof ShoppingListSummarySchema>;
