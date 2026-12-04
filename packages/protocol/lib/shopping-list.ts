import { z } from "zod";

export const ShoppingListItemSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string().min(1),
  checked: z.boolean(),
});
export const ShoppingListAccessSchema = z.enum(["none", "view", "edit"]);
export const ShoppingListSchema = z.strictObject({
  enabled: z.boolean(),
  access: ShoppingListAccessSchema,
  pinned: z.boolean(),
  items: z.array(ShoppingListItemSchema),
});
export const ShoppingListSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  profiles: z.array(z.strictObject({ username: z.string(), access: ShoppingListAccessSchema })),
});
export const ShoppingListItemChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), text: z.string().trim().min(1).max(200) }),
  z.strictObject({
    action: z.literal("edit"),
    id: z.string().min(1),
    text: z.string().trim().min(1).max(200),
  }),
  z.strictObject({ action: z.literal("check"), id: z.string().min(1), checked: z.boolean() }),
  z.strictObject({ action: z.literal("remove"), id: z.string().min(1) }),
]);
export type ShoppingListItem = z.infer<typeof ShoppingListItemSchema>;
export type ShoppingListAccess = z.infer<typeof ShoppingListAccessSchema>;
export type ShoppingList = z.infer<typeof ShoppingListSchema>;
export type ShoppingListSettings = z.infer<typeof ShoppingListSettingsSchema>;
