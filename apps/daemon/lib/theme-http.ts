import type { IncomingMessage } from "node:http";
import { SaveCustomThemeRequestSchema, ThemeSettingsSchema } from "@alfred/protocol";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link themeHttp} serves. */
export function isThemePath(path: string): boolean {
  return path === "/auth/theme" || path.startsWith("/auth/theme/");
}

function customThemeId(path: string): string | undefined {
  const prefix = "/auth/theme/custom/";
  if (!path.startsWith(prefix)) return undefined;
  const raw = path.slice(prefix.length);
  if (raw.length === 0 || raw.includes("/")) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/**
 * Per-Profile theme settings and custom imported themes:
 * - `GET /auth/theme`
 * - `POST /auth/theme/settings`
 * - `POST /auth/theme/custom`
 * - `DELETE /auth/theme/custom/<id>`
 */
export function themeHttp(store: ProfileStore) {
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }

    if (req.method === "GET" && path === "/auth/theme") {
      reply(200, store.themeState(identity.id));
      return;
    }

    if (req.method === "POST" && path === "/auth/theme/settings") {
      const body = await readJson(req);
      const parsed = ThemeSettingsSchema.safeParse(body);
      if (!parsed.success) {
        reply(400, { error: "invalid_theme_settings" });
        return;
      }
      reply(200, store.saveThemeSettings(identity.id, parsed.data));
      return;
    }

    if (req.method === "POST" && path === "/auth/theme/custom") {
      const body = await readJson(req);
      const parsed = SaveCustomThemeRequestSchema.safeParse(body);
      if (!parsed.success) {
        reply(400, { error: "invalid_custom_theme" });
        return;
      }
      reply(200, store.upsertCustomTheme(identity.id, parsed.data));
      return;
    }

    const themeId = customThemeId(path);
    if (req.method === "DELETE" && themeId !== undefined) {
      reply(200, store.deleteCustomTheme(identity.id, themeId));
      return;
    }

    reply(404, { error: "not_found" });
  };
}
