import { z } from "zod";

export const ThemeVariantSchema = z.enum(["light", "dark"]);
export type ThemeVariant = z.infer<typeof ThemeVariantSchema>;

/** Per-Profile theme preferences synced across all of that Profile's devices. */
export const ThemeSettingsSchema = z.strictObject({
  activeThemeId: z.string().min(1),
  defaultDarkThemeId: z.string().min(1),
  defaultLightThemeId: z.string().min(1),
  useSystemTheme: z.boolean(),
});
export type ThemeSettings = z.infer<typeof ThemeSettingsSchema>;

/** A custom or imported theme (PiFrame JSON or converted VS Code theme) stored per Profile. */
export const CustomThemeEntrySchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  variant: ThemeVariantSchema,
  json: z.record(z.string(), z.unknown()),
});
export type CustomThemeEntry = z.infer<typeof CustomThemeEntrySchema>;

/** Request body for importing/saving a custom theme for the signed-in Profile. */
export const SaveCustomThemeRequestSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  variant: ThemeVariantSchema,
  json: z.record(z.string(), z.unknown()),
  activate: z.boolean().exactOptional(),
});
export type SaveCustomThemeRequest = z.infer<typeof SaveCustomThemeRequestSchema>;

/** Full per-Profile theme state returned by `GET /auth/theme` and mutations. */
export const ProfileThemeStateSchema = z.strictObject({
  settings: ThemeSettingsSchema,
  customThemes: z.array(CustomThemeEntrySchema),
});
export type ProfileThemeState = z.infer<typeof ProfileThemeStateSchema>;
