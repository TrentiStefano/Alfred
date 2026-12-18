import type { ConnectorAdmin } from "./connectors-config.ts";
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { createApprovalStore, shoppingBatchCallKey, type ApprovalStore } from "./approvals.ts";
import { createDemoNoteStore } from "./demo-note-tool.ts";
import { createPushSubscriptionStore } from "./push-notifications.ts";
import { createTriggerStore, type StoredTrigger } from "./triggers.ts";
import type { EventDirectory } from "./trigger-events.ts";
import type { TriggerWebhooks } from "./trigger-webhooks.ts";
import { createFollowUpStore } from "./follow-ups.ts";
import type { TriggerScheduler } from "./trigger-scheduler.ts";
import type { ConnectorClock } from "./remote-connectors.ts";
import {
  AgentAppearanceSchema,
  DEFAULT_MAIN_AGENT_NAME,
  DEFAULT_MAIN_THREAD_ID,
  ProfileCredentialsSchema,
  ProfilePasswordSchema,
  type AgentAppearance,
  type AgentKind,
  type ApprovalRisk,
  type ConnectorsList,
  type CustomThemeEntry,
  type Profile,
  type ProfileThemeState,
  type SaveCustomThemeRequest,
  type ShoppingListAccess,
  type ShoppingListItem,
  type ThemeSettings,
} from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";
import type { AttachmentStore } from "./attachments.ts";
import { MAIN_AGENT_ID, OWNER_ID, type AgentOrigin } from "./agent-config.ts";
export type { AgentOrigin };
import { SHOPPING_BATCH_TOOL, createToolCatalog, type ToolCatalog } from "./tool-catalog.ts";

/** The Main Agent in its Thread, for work from before Subagents. */
const MAIN_AGENT_ORIGIN: AgentOrigin = {
  agentId: MAIN_AGENT_ID,
  agentName: DEFAULT_MAIN_AGENT_NAME,
  threadId: DEFAULT_MAIN_THREAD_ID,
};

const derive = promisify(scrypt);

/** The key prefix of a Profile's one-time "grant your Standing Approval again" notice. */
const REGRANT_NOTICE = "regrant_notice:";
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;

interface Account {
  id: string;
  username: string;
  hash: string;
  temporary: number;
}

function publicProfile(account: Account): Profile {
  return {
    username: account.username,
    owner: account.id === OWNER_ID,
    passwordChangeRequired: account.temporary === 1,
  };
}

async function passwordHash(password: string, salt = randomBytes(16).toString("hex")) {
  const key = (await derive(password, salt, 64)) as Buffer;
  return salt + key.toString("hex");
}

async function matches(password: string, hash: string): Promise<boolean> {
  const actual = await passwordHash(password, hash.slice(0, 32));
  return timingSafeEqual(Buffer.from(actual), Buffer.from(hash));
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface ProfileStoreOptions {
  /** The clock Approvals expire by; tests move it forward. */
  now?: () => number;
  /** The Connectors the daemon installs, by name, so the Permissions page shows their Tools as available. */
  enabledConnectors?: readonly string[];
  /** Every Tool Alfred registers; without it, a catalog of the built-in Tools. */
  toolCatalog?: ToolCatalog;
}

export function openProfiles(path: string, options: ProfileStoreOptions = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
      hash TEXT NOT NULL, temporary INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profile_sessions (
      token TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_by_profile ON profile_sessions(profile_id);
    CREATE TABLE IF NOT EXISTS agent_appearances (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      agent_id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      avatar_id TEXT NOT NULL,
      ink TEXT NOT NULL,
      PRIMARY KEY (profile_id, agent_id),
      UNIQUE (profile_id, name_key)
    );
    CREATE TABLE IF NOT EXISTS shopping_list_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT OR IGNORE INTO shopping_list_settings VALUES ('enabled', 'false');
    CREATE TABLE IF NOT EXISTS host_update_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT OR IGNORE INTO host_update_settings VALUES ('enabled', 'false');
    CREATE TABLE IF NOT EXISTS voice_provider_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shopping_list_operations (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      request_key TEXT NOT NULL, list_id TEXT NOT NULL REFERENCES shopping_lists(id),
      items TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(profile_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS shopping_list_access (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id), access TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_list_items (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_list_pages (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id), pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS shopping_lists (
      id TEXT PRIMARY KEY, owner_profile_id TEXT REFERENCES profiles(id),
      name TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('shared', 'private'))
    );
    CREATE TABLE IF NOT EXISTS shopping_list_entries (
      id TEXT PRIMARY KEY, list_id TEXT NOT NULL REFERENCES shopping_lists(id),
      text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_list_drafts (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      request_key TEXT NOT NULL, list_id TEXT REFERENCES shopping_lists(id),
      items TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
      review_requested INTEGER NOT NULL DEFAULT 0,
      UNIQUE(profile_id, request_key)
    );
    CREATE TABLE IF NOT EXISTS shopping_list_migrations (name TEXT PRIMARY KEY);
    INSERT OR IGNORE INTO shopping_lists VALUES ('shared', NULL, 'Shared list', 'shared');
    CREATE TABLE IF NOT EXISTS profile_theme_settings (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id),
      active_theme_id TEXT NOT NULL,
      default_dark_theme_id TEXT NOT NULL,
      default_light_theme_id TEXT NOT NULL,
      use_system_theme INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS profile_custom_themes (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      theme_id TEXT NOT NULL,
      name TEXT NOT NULL,
      variant TEXT NOT NULL CHECK (variant IN ('light', 'dark')),
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, theme_id)
    );
  `);
  const pageColumns = db.prepare("PRAGMA table_info(shopping_list_pages)").all() as {
    name: string;
  }[];
  if (!pageColumns.some((column) => column.name === "active_list_id")) {
    db.exec("ALTER TABLE shopping_list_pages ADD COLUMN active_list_id TEXT");
  }
  const draftColumns = db.prepare("PRAGMA table_info(shopping_list_drafts)").all() as {
    name: string;
  }[];
  if (!draftColumns.some((column) => column.name === "review_requested")) {
    db.exec(
      "ALTER TABLE shopping_list_drafts ADD COLUMN review_requested INTEGER NOT NULL DEFAULT 0",
    );
  }
  // The Agent whose Tool call made a draft, so the batch it becomes names that Agent.
  if (!draftColumns.some((column) => column.name === "origin")) {
    db.exec("ALTER TABLE shopping_list_drafts ADD COLUMN origin TEXT");
  }
  const legacyItemsCopied = db
    .prepare("SELECT name FROM shopping_list_migrations WHERE name = 'shared_items_copied'")
    .get();
  if (legacyItemsCopied === undefined) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        INSERT OR IGNORE INTO shopping_list_entries (id, list_id, text, checked, position)
          SELECT id, 'shared', text, checked, position FROM shopping_list_items;
        INSERT INTO shopping_list_migrations VALUES ('shared_items_copied');
      `);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function byUsername(username: string): Account | undefined {
    return db.prepare("SELECT * FROM profiles WHERE username = ?").get(username) as unknown as
      Account | undefined;
  }

  function authenticate(token: string): Account | undefined {
    return db
      .prepare(
        `
      SELECT p.* FROM profiles p JOIN profile_sessions s ON p.id = s.profile_id
      WHERE s.token = ? AND s.expires > ?
    `,
      )
      .get(digest(token), Date.now()) as unknown as Account | undefined;
  }

  const themeListeners = new Set<(profileId: string) => void>();
  function notifyThemeChanged(profileId: string): void {
    for (const listener of themeListeners) listener(profileId);
  }

  function issueSession(account: Account) {
    const token = randomBytes(32).toString("base64url");
    db.prepare("DELETE FROM profile_sessions WHERE expires <= ?").run(Date.now());
    db.prepare("INSERT INTO profile_sessions VALUES (?, ?, ?)").run(
      digest(token),
      account.id,
      Date.now() + sessionLifetime,
    );
    return { token, profile: publicProfile(account) };
  }

  const store = {
    approvals: createApprovalStore(
      db,
      options.now,
      options.toolCatalog ?? createToolCatalog(options.enabledConnectors),
    ),
    demoNotes: createDemoNoteStore(db),
    pushSubscriptions: createPushSubscriptionStore(db, digest),
    triggers: createTriggerStore(db),
    followUps: createFollowUpStore(db),

    async bootstrap(username: string, password: string): Promise<boolean> {
      ProfileCredentialsSchema.parse({ username, password });
      ProfilePasswordSchema.parse({ password });
      const hash = await passwordHash(password);
      return (
        db.prepare("INSERT OR IGNORE INTO profiles VALUES ('owner', ?, ?, 0)").run(username, hash)
          .changes === 1
      );
    },
    async signIn(username: string, password: string) {
      const account = byUsername(username);
      const valid = await matches(password, account?.hash ?? "0".repeat(160));
      if (!valid || account === undefined || byUsername(username)?.hash !== account.hash) {
        return undefined;
      }
      return issueSession(account);
    },
    authenticate,
    /** Whether `password` is the Profile's current password, such as to approve a destructive call. */
    async verifyPassword(profileId: string, password: string): Promise<boolean> {
      const account = db
        .prepare("SELECT * FROM profiles WHERE id = ?")
        .get(profileId) as unknown as Account | undefined;
      return await matches(password, account?.hash ?? "0".repeat(160));
    },
    profile(token: string) {
      const account = authenticate(token);
      return account === undefined ? undefined : publicProfile(account);
    },
    identity(token: string) {
      const account = authenticate(token);
      return account === undefined || account.temporary !== 0
        ? undefined
        : { id: account.id, owner: account.id === OWNER_ID };
    },
    /** The username of a Profile, as `connectors.yaml` lists it. */
    usernameOf(profileId: string): string | undefined {
      const row = db.prepare("SELECT username FROM profiles WHERE id = ?").get(profileId) as
        { username: string } | undefined;
      return row?.username;
    },
    appearanceProfile(token: string, username: string | undefined) {
      const account = authenticate(token);
      if (account === undefined || account.temporary !== 0) return "unauthorized";
      if (username === undefined || username === account.username) return { id: account.id };
      if (account.id !== OWNER_ID) return "unauthorized";
      const target = byUsername(username);
      return target === undefined ? "not_found" : { id: target.id };
    },
    /** The appearance the Profile saved for one of its Agents, if it saved one. */
    agentAppearance(profileId: string, agentId: string): AgentAppearance | null {
      const row = db
        .prepare(
          `SELECT name, avatar_id AS avatarId, ink FROM agent_appearances
           WHERE profile_id = ? AND agent_id = ?`,
        )
        .get(profileId, agentId);
      return row === undefined ? null : AgentAppearanceSchema.parse(row);
    },
    /**
     * Saves how one of the Profile's Agents looks. False when another Agent of the Profile already
     * goes by the name: a saved one, or one of `otherNames` (the names other Agents go by without
     * a saved appearance).
     */
    saveAgentAppearance(
      profileId: string,
      agentId: string,
      appearance: AgentAppearance,
      otherNames: readonly string[] = [],
    ): boolean {
      const { name, avatarId, ink } = appearance;
      const nameKey = agentNameKey(name);
      if (otherNames.some((other) => agentNameKey(other) === nameKey)) return false;
      return (
        db
          .prepare(
            `INSERT INTO agent_appearances (profile_id, agent_id, name, name_key, avatar_id, ink)
             SELECT ?, ?, ?, ?, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM agent_appearances
               WHERE profile_id = ? AND name_key = ? AND agent_id <> ?
             )
             ON CONFLICT (profile_id, agent_id) DO UPDATE SET
               name = excluded.name, name_key = excluded.name_key,
               avatar_id = excluded.avatar_id, ink = excluded.ink`,
          )
          .run(profileId, agentId, name, nameKey, avatarId, ink, profileId, nameKey, agentId)
          .changes === 1
      );
    },
    signOut(token: string): void {
      this.pushSubscriptions.disable(token);
      db.prepare("DELETE FROM profile_sessions WHERE token = ?").run(digest(token));
    },
    list() {
      return (
        db.prepare("SELECT * FROM profiles ORDER BY username").all() as unknown as Account[]
      ).map(publicProfile);
    },
    shoppingListEnabled(): boolean {
      return (
        db.prepare("SELECT value FROM shopping_list_settings WHERE key = 'enabled'").get()
          ?.value === "true"
      );
    },
    setShoppingListEnabled(enabled: boolean): void {
      db.prepare("UPDATE shopping_list_settings SET value = ? WHERE key = 'enabled'").run(
        String(enabled),
      );
    },
    shoppingListAccess(profileId: string): ShoppingListAccess {
      const row = db
        .prepare("SELECT access FROM shopping_list_access WHERE profile_id = ?")
        .get(profileId) as { access: ShoppingListAccess } | undefined;
      return row?.access ?? "none";
    },
    setShoppingListAccess(username: string, access: ShoppingListAccess): boolean {
      const account = byUsername(username);
      if (account === undefined || account.id === OWNER_ID) return false;
      if (access === "none")
        db.prepare("DELETE FROM shopping_list_access WHERE profile_id = ?").run(account.id);
      else
        db.prepare(
          "INSERT INTO shopping_list_access VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET access = excluded.access",
        ).run(account.id, access);
      return true;
    },
    shoppingListItems(listId = "shared"): ShoppingListItem[] {
      return (
        db
          .prepare(
            "SELECT id, text, checked FROM shopping_list_entries WHERE list_id = ? ORDER BY position, id",
          )
          .all(listId) as { id: string; text: string; checked: number }[]
      ).map((item) => ({ id: item.id, text: item.text, checked: item.checked === 1 }));
    },
    shoppingListSummaries(profileId: string, sharedAccess: ShoppingListAccess) {
      return db
        .prepare(
          `SELECT id, name, kind FROM shopping_lists
         WHERE (kind = 'shared' AND ? <> 'none') OR owner_profile_id = ?
         ORDER BY CASE kind WHEN 'shared' THEN 0 ELSE 1 END, name COLLATE NOCASE, id`,
        )
        .all(sharedAccess, profileId) as { id: string; name: string; kind: "shared" | "private" }[];
    },
    shoppingListName(listId: string): string | undefined {
      const row = db.prepare("SELECT name FROM shopping_lists WHERE id = ?").get(listId) as
        { name: string } | undefined;
      return row?.name;
    },
    shoppingListAccessFor(profileId: string, listId: string): ShoppingListAccess {
      const list = db
        .prepare("SELECT kind, owner_profile_id FROM shopping_lists WHERE id = ?")
        .get(listId) as { kind: "shared" | "private"; owner_profile_id: string | null } | undefined;
      if (list === undefined) return "none";
      if (list.kind === "private") return list.owner_profile_id === profileId ? "edit" : "none";
      return profileId === OWNER_ID ? "edit" : this.shoppingListAccess(profileId);
    },
    createPrivateShoppingList(profileId: string, name: string): string {
      const id = randomUUID();
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO shopping_lists VALUES (?, ?, ?, 'private')").run(
          id,
          profileId,
          name,
        );
        db.prepare(
          "INSERT INTO shopping_list_pages (profile_id, pinned, active_list_id) VALUES (?, 0, ?) ON CONFLICT(profile_id) DO UPDATE SET active_list_id = excluded.active_list_id",
        ).run(profileId, id);
        db.exec("COMMIT");
        return id;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    shoppingListActive(profileId: string, sharedAccess: ShoppingListAccess): string | null {
      const selected = db
        .prepare("SELECT active_list_id FROM shopping_list_pages WHERE profile_id = ?")
        .get(profileId) as { active_list_id: string | null } | undefined;
      const id = selected?.active_list_id;
      if (id !== null && id !== undefined && this.shoppingListAccessFor(profileId, id) !== "none")
        return id;
      return this.shoppingListSummaries(profileId, sharedAccess)[0]?.id ?? null;
    },
    setShoppingListActive(profileId: string, listId: string): boolean {
      if (this.shoppingListAccessFor(profileId, listId) === "none") return false;
      db.prepare(
        "INSERT INTO shopping_list_pages (profile_id, pinned, active_list_id) VALUES (?, 0, ?) ON CONFLICT(profile_id) DO UPDATE SET active_list_id = excluded.active_list_id",
      ).run(profileId, listId);
      return true;
    },
    changeShoppingList(
      listId: string,
      change:
        | { action: "add"; text: string; listId?: string | undefined }
        | { action: "edit"; id: string; text: string; listId?: string | undefined }
        | { action: "check"; id: string; checked: boolean; listId?: string | undefined }
        | { action: "remove"; id: string; listId?: string | undefined },
    ): boolean {
      if (change.action === "add") {
        db.prepare(
          "INSERT INTO shopping_list_entries VALUES (?, ?, ?, 0, COALESCE((SELECT MAX(position) + 1 FROM shopping_list_entries WHERE list_id = ?), 0))",
        ).run(randomUUID(), listId, change.text, listId);
        return true;
      }
      if (change.action === "edit")
        return (
          db
            .prepare("UPDATE shopping_list_entries SET text = ? WHERE id = ? AND list_id = ?")
            .run(change.text, change.id, listId).changes === 1
        );
      if (change.action === "check")
        return (
          db
            .prepare("UPDATE shopping_list_entries SET checked = ? WHERE id = ? AND list_id = ?")
            .run(Number(change.checked), change.id, listId).changes === 1
        );
      return (
        db
          .prepare("DELETE FROM shopping_list_entries WHERE id = ? AND list_id = ?")
          .run(change.id, listId).changes === 1
      );
    },
    shoppingListPinned(profileId: string): boolean {
      return (
        db.prepare("SELECT pinned FROM shopping_list_pages WHERE profile_id = ?").get(profileId)
          ?.pinned === 1
      );
    },
    setShoppingListPinned(profileId: string, pinned: boolean): void {
      db.prepare(
        "INSERT INTO shopping_list_pages (profile_id, pinned) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET pinned = excluded.pinned",
      ).run(profileId, Number(pinned));
    },
    subscribeTheme(listener: (profileId: string) => void): () => void {
      themeListeners.add(listener);
      return () => {
        themeListeners.delete(listener);
      };
    },
    themeState(profileId: string): ProfileThemeState {
      const row = db
        .prepare(
          `SELECT active_theme_id AS activeThemeId, default_dark_theme_id AS defaultDarkThemeId,
                  default_light_theme_id AS defaultLightThemeId, use_system_theme AS useSystemTheme
           FROM profile_theme_settings WHERE profile_id = ?`,
        )
        .get(profileId) as
        | {
            activeThemeId: string;
            defaultDarkThemeId: string;
            defaultLightThemeId: string;
            useSystemTheme: number;
          }
        | undefined;
      const settings: ThemeSettings =
        row === undefined
          ? {
              activeThemeId: "alfred-light",
              defaultDarkThemeId: "alfred-dark",
              defaultLightThemeId: "alfred-light",
              useSystemTheme: false,
            }
          : {
              activeThemeId: row.activeThemeId,
              defaultDarkThemeId: row.defaultDarkThemeId,
              defaultLightThemeId: row.defaultLightThemeId,
              useSystemTheme: row.useSystemTheme === 1,
            };
      const rows = db
        .prepare(
          `SELECT theme_id AS id, name, variant, json FROM profile_custom_themes
           WHERE profile_id = ? ORDER BY name COLLATE NOCASE, theme_id`,
        )
        .all(profileId) as unknown as {
        id: string;
        name: string;
        variant: "light" | "dark";
        json: string;
      }[];
      const customThemes: CustomThemeEntry[] = rows.map((entry) => ({
        id: entry.id,
        name: entry.name,
        variant: entry.variant,
        json: JSON.parse(entry.json) as Record<string, unknown>,
      }));
      return { settings, customThemes };
    },
    saveThemeSettings(profileId: string, settings: ThemeSettings): ProfileThemeState {
      db.prepare(
        `INSERT INTO profile_theme_settings
           (profile_id, active_theme_id, default_dark_theme_id, default_light_theme_id, use_system_theme)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           active_theme_id = excluded.active_theme_id,
           default_dark_theme_id = excluded.default_dark_theme_id,
           default_light_theme_id = excluded.default_light_theme_id,
           use_system_theme = excluded.use_system_theme`,
      ).run(
        profileId,
        settings.activeThemeId,
        settings.defaultDarkThemeId,
        settings.defaultLightThemeId,
        Number(settings.useSystemTheme),
      );
      notifyThemeChanged(profileId);
      return this.themeState(profileId);
    },
    upsertCustomTheme(profileId: string, request: SaveCustomThemeRequest): ProfileThemeState {
      db.prepare(
        `INSERT INTO profile_custom_themes (profile_id, theme_id, name, variant, json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id, theme_id) DO UPDATE SET
           name = excluded.name,
           variant = excluded.variant,
           json = excluded.json,
           updated_at = excluded.updated_at`,
      ).run(
        profileId,
        request.id,
        request.name,
        request.variant,
        JSON.stringify(request.json),
        new Date().toISOString(),
      );
      if (request.activate === true) {
        const current = this.themeState(profileId).settings;
        this.saveThemeSettings(profileId, {
          ...current,
          activeThemeId: request.id,
          defaultLightThemeId:
            request.variant === "light" ? request.id : current.defaultLightThemeId,
          defaultDarkThemeId: request.variant === "dark" ? request.id : current.defaultDarkThemeId,
          useSystemTheme: false,
        });
        return this.themeState(profileId);
      }
      notifyThemeChanged(profileId);
      return this.themeState(profileId);
    },
    deleteCustomTheme(profileId: string, themeId: string): ProfileThemeState {
      db.prepare("DELETE FROM profile_custom_themes WHERE profile_id = ? AND theme_id = ?").run(
        profileId,
        themeId,
      );
      const current = this.themeState(profileId).settings;
      const fallbackActive =
        current.activeThemeId === themeId ? "alfred-light" : current.activeThemeId;
      const fallbackDark =
        current.defaultDarkThemeId === themeId ? "alfred-dark" : current.defaultDarkThemeId;
      const fallbackLight =
        current.defaultLightThemeId === themeId ? "alfred-light" : current.defaultLightThemeId;
      if (
        fallbackActive !== current.activeThemeId ||
        fallbackDark !== current.defaultDarkThemeId ||
        fallbackLight !== current.defaultLightThemeId
      ) {
        return this.saveThemeSettings(profileId, {
          ...current,
          activeThemeId: fallbackActive,
          defaultDarkThemeId: fallbackDark,
          defaultLightThemeId: fallbackLight,
        });
      }
      notifyThemeChanged(profileId);
      return this.themeState(profileId);
    },
    /**
     * Whether `profileId` has yet to see the one-time notice that its per-list Standing Approval for
     * Shopping List batches was removed when the Shopping List moved onto the shared rules.
     */
    regrantNoticePending(profileId: string): boolean {
      return (
        db
          .prepare("SELECT value FROM shopping_list_settings WHERE key = ?")
          .get(`${REGRANT_NOTICE}${profileId}`)?.value === "true"
      );
    },
    /** Dismisses the grant-again notice for good, in the Shopping List and on Permissions alike. */
    dismissRegrantNotice(profileId: string): void {
      db.prepare("DELETE FROM shopping_list_settings WHERE key = ?").run(
        `${REGRANT_NOTICE}${profileId}`,
      );
    },
    eligibleShoppingLists(profileId: string) {
      if (!this.shoppingListEnabled()) return [];
      return this.shoppingListSummaries(
        profileId,
        profileId === OWNER_ID ? "edit" : this.shoppingListAccess(profileId),
      ).filter((list) => this.shoppingListAccessFor(profileId, list.id) === "edit");
    },
    createShoppingListDraft(
      profileId: string,
      requestKey: string,
      items: string[],
      listId?: string,
      reviewRequested = false,
      origin?: AgentOrigin,
    ) {
      if (!this.shoppingListEnabled()) return undefined;
      const existing = db
        .prepare(
          "SELECT id, list_id, items, status, review_requested FROM shopping_list_drafts WHERE profile_id = ? AND request_key = ?",
        )
        .get(profileId, requestKey) as
        | {
            id: string;
            list_id: string | null;
            items: string;
            status: string;
            review_requested: number;
          }
        | undefined;
      if (existing !== undefined) {
        return {
          id: existing.id,
          listId: existing.list_id,
          items: JSON.parse(existing.items) as string[],
          status: existing.status,
          reviewRequested: existing.review_requested === 1,
        };
      }
      const eligible = this.eligibleShoppingLists(profileId);
      if (
        eligible.length === 0 ||
        (listId !== undefined && eligible.every((list) => list.id !== listId))
      )
        return undefined;
      const id = randomUUID();
      const status = listId === undefined ? "picker" : "draft";
      db.prepare(
        "INSERT INTO shopping_list_drafts (id, profile_id, request_key, list_id, items, status, created_at, review_requested, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        id,
        profileId,
        requestKey,
        listId ?? null,
        JSON.stringify(items),
        status,
        new Date().toISOString(),
        reviewRequested ? 1 : 0,
        origin === undefined ? null : JSON.stringify(origin),
      );
      return {
        id,
        listId: listId ?? null,
        items: [...items],
        status,
        reviewRequested,
      };
    },
    shoppingListDrafts(profileId: string) {
      if (!this.shoppingListEnabled()) return [];
      return (
        db
          .prepare(
            "SELECT id, list_id, items, status, review_requested FROM shopping_list_drafts WHERE profile_id = ? AND status IN ('picker', 'draft') ORDER BY created_at",
          )
          .all(profileId) as {
          id: string;
          list_id: string | null;
          items: string;
          status: string;
          review_requested: number;
        }[]
      ).map((draft) => ({
        id: draft.id,
        listId: draft.list_id,
        items: JSON.parse(draft.items) as string[],
        status: draft.status,
        reviewRequested: draft.review_requested === 1,
      }));
    },
    transitionShoppingListDraft(
      profileId: string,
      id: string,
      action: "select" | "edit" | "submit" | "cancel",
      listId?: string,
      items?: string[],
    ) {
      const draft = db
        .prepare(
          "SELECT request_key, list_id, items, status, review_requested, origin FROM shopping_list_drafts WHERE id = ? AND profile_id = ?",
        )
        .get(id, profileId) as
        | {
            request_key: string;
            list_id: string | null;
            items: string;
            status: string;
            review_requested: number;
            origin: string | null;
          }
        | undefined;
      if (draft === undefined || !this.shoppingListEnabled()) return undefined;
      if (action === "cancel") {
        if (draft.status !== "picker" && draft.status !== "draft") return undefined;
        db.prepare("UPDATE shopping_list_drafts SET status = 'canceled' WHERE id = ?").run(id);
        return { status: "canceled" };
      }
      if (action === "select") {
        if (
          draft.status !== "picker" ||
          listId === undefined ||
          this.eligibleShoppingLists(profileId).every((list) => list.id !== listId)
        )
          return undefined;
        db.prepare(
          "UPDATE shopping_list_drafts SET list_id = ?, status = 'draft' WHERE id = ?",
        ).run(listId, id);
        return { status: "draft", listId, items: JSON.parse(draft.items) as string[] };
      }
      if (
        draft.status !== "draft" ||
        draft.list_id === null ||
        this.eligibleShoppingLists(profileId).every((list) => list.id !== draft.list_id)
      )
        return undefined;
      if (action === "edit") {
        if (
          items === undefined ||
          items.length < 1 ||
          items.length > 100 ||
          items.some((item) => item.trim().length === 0 || item.length > 200)
        )
          return undefined;
        db.prepare("UPDATE shopping_list_drafts SET items = ? WHERE id = ?").run(
          JSON.stringify(items),
          id,
        );
        return { status: "draft", listId: draft.list_id, items };
      }
      const batch = items ?? (JSON.parse(draft.items) as string[]);
      if (
        batch.length < 1 ||
        batch.length > 100 ||
        batch.some((item) => item.trim().length === 0 || item.length > 200)
      )
        return undefined;
      if (items !== undefined && JSON.stringify(items) !== draft.items) {
        db.prepare("UPDATE shopping_list_drafts SET items = ? WHERE id = ?").run(
          JSON.stringify(items),
          id,
        );
      }
      const submitted = this.submitShoppingListBatch(
        profileId,
        `draft:${id}:${draft.request_key}`,
        draft.list_id,
        batch,
        draft.review_requested === 1,
        draft.origin === null ? undefined : (JSON.parse(draft.origin) as AgentOrigin),
      );
      if (submitted === undefined || submitted.status === "conflict") return undefined;
      db.prepare(
        "UPDATE shopping_list_drafts SET status = 'submitted' WHERE id = ? AND status = 'draft'",
      ).run(id);
      return {
        status: "submitted",
        operationId: submitted.id,
        approval: submitted.status === "pending",
      };
    },
    /**
     * Records `profileId`'s batch once per `requestKey`, adding it now or asking for an Approval as
     * the rules say. With `parkedTaskId`, the Tool call that made it waits for that Approval.
     */
    submitShoppingListBatch(
      profileId: string,
      requestKey: string,
      listId: string,
      items: string[],
      review: boolean,
      origin: AgentOrigin = MAIN_AGENT_ORIGIN,
      parkedTaskId?: number,
    ) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const existing = db
          .prepare(
            "SELECT id, status, list_id, items FROM shopping_list_operations WHERE profile_id = ? AND request_key = ?",
          )
          .get(profileId, requestKey) as
          { id: string; status: string; list_id: string; items: string } | undefined;
        if (existing !== undefined) {
          const samePayload =
            existing.list_id === listId && existing.items === JSON.stringify(items);
          db.exec("COMMIT");
          return {
            id: existing.id,
            status: samePayload ? existing.status : "conflict",
            deduplicated: true,
          };
        }
        if (
          !this.shoppingListEnabled() ||
          this.shoppingListAccessFor(profileId, listId) !== "edit"
        ) {
          db.exec("ROLLBACK");
          return undefined;
        }
        // The shared rules decide whether the batch asks, whom, and at which Risk level. A batch the
        // Profile asked to review always asks the Profile, as a `write` call unless rules say more.
        const listName = this.shoppingListName(listId) ?? "Shopping List";
        const route = this.approvals.route(
          profileId,
          SHOPPING_BATCH_TOOL.name,
          SHOPPING_BATCH_TOOL.risk,
          false,
          { agentId: origin.agentId, arguments: { list: listName, items } },
        );
        const ask: { risk: ApprovalRisk; deciderId: string } | undefined = route.ask
          ? route
          : review
            ? { risk: "write", deciderId: profileId }
            : undefined;
        const pending = ask !== undefined;
        const id = randomUUID();
        const status = pending ? "pending" : "approved";
        db.prepare("INSERT INTO shopping_list_operations VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          id,
          profileId,
          requestKey,
          listId,
          JSON.stringify(items),
          status,
          new Date().toISOString(),
        );
        if (!pending) {
          insertShoppingListItems(db, listId, items);
          if (!route.ask && route.standing !== undefined) {
            this.approvals.recordStandingCall({
              callKey: shoppingBatchCallKey(id),
              profileId,
              tool: SHOPPING_BATCH_TOOL.name,
              ...origin,
              grantChangeId: route.standing,
            });
          }
        }
        const approval =
          ask === undefined
            ? undefined
            : this.approvals.parkShoppingBatch({
                profileId,
                deciderId: ask.deciderId,
                risk: ask.risk,
                operationId: id,
                ...origin,
                listName: this.shoppingListName(listId) ?? "Shopping List",
                items,
                ...(parkedTaskId !== undefined ? { taskId: parkedTaskId } : {}),
              });
        db.exec("COMMIT");
        if (approval !== undefined && ask !== undefined) {
          this.approvals.announce(approval, ask.deciderId);
        }
        return { id, status, deduplicated: false };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    /**
     * Apply a decision to a pending batch inside the caller's transaction. Returns true when it was
     * applied, false when approving found edit access gone (the batch is denied instead), and
     * undefined when `profileId` may not decide it now (nothing changes).
     */
    applyShoppingListDecision(
      profileId: string,
      id: string,
      decision: "approve" | "deny" | "cancel",
    ): boolean | undefined {
      const operation = db
        .prepare(
          "SELECT profile_id, list_id, items, status FROM shopping_list_operations WHERE id = ?",
        )
        .get(id) as
        { profile_id: string; list_id: string; items: string; status: string } | undefined;
      if (operation === undefined || operation.status !== "pending") return undefined;
      // The batch's Approval names who answers it. The Profile whose Agent made it may still deny
      // or cancel it, but only the decider may approve it.
      const deciderId =
        this.approvals.awaiting("shopping_list_batch", id)?.deciderId ?? operation.profile_id;
      const decider = profileId === deciderId;
      if (!decider && operation.profile_id !== profileId) return undefined;
      if (decision !== "approve") {
        db.prepare("UPDATE shopping_list_operations SET status = ? WHERE id = ?").run(
          decision === "cancel" ? "canceled" : "denied",
          id,
        );
        return true;
      }
      if (!decider) return undefined;
      if (
        !this.shoppingListEnabled() ||
        this.shoppingListAccessFor(operation.profile_id, operation.list_id) !== "edit"
      ) {
        db.prepare("UPDATE shopping_list_operations SET status = 'denied' WHERE id = ?").run(id);
        return false;
      }
      insertShoppingListItems(db, operation.list_id, JSON.parse(operation.items) as string[]);
      db.prepare("UPDATE shopping_list_operations SET status = 'approved' WHERE id = ?").run(id);
      return true;
    },
    /**
     * A decision from the Shopping List Page; its Approval in the inbox is resolved with it. The Page
     * has no password prompt, so a `destructive` batch is approved only from the Approvals inbox:
     * approving one here is refused with `approval_password_required`.
     */
    resolveShoppingListOperation(
      profileId: string,
      id: string,
      decision: "approve" | "deny" | "cancel",
    ): boolean | "approval_password_required" {
      db.exec("BEGIN IMMEDIATE");
      let settled: ReturnType<ApprovalStore["settledElsewhere"]>;
      let applied: boolean | undefined;
      try {
        if (
          decision === "approve" &&
          this.approvals.awaiting("shopping_list_batch", id)?.risk === "destructive"
        ) {
          db.exec("ROLLBACK");
          return "approval_password_required";
        }
        applied = this.applyShoppingListDecision(profileId, id, decision);
        if (applied === undefined) {
          db.exec("ROLLBACK");
          return false;
        }
        settled = this.approvals.settledElsewhere(
          "shopping_list_batch",
          id,
          applied && decision === "approve" ? "approve" : "reject",
        );
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (settled !== undefined) this.approvals.announce(settled.approval, settled.deciderId);
      return applied;
    },
    /**
     * Pending batches `profileId`'s Agent made, and other Profiles' batches whose Approval it answers,
     * such as under the Owner's explicit rule. Another Profile's items stay private.
     */
    shoppingListOperations(profileId: string) {
      const rows = db
        .prepare(
          `SELECT id, profile_id, list_id, status, created_at FROM shopping_list_operations
           WHERE status = 'pending' AND (profile_id = ? OR id IN (
             SELECT source_ref FROM approvals WHERE source = 'shopping_list_batch' AND decider_id = ?
           )) ORDER BY created_at`,
        )
        .all(profileId, profileId);
      return (
        rows as {
          id: string;
          profile_id: string;
          list_id: string;
          status: string;
          created_at: string;
        }[]
      ).map((row) => ({
        id: row.id,
        status: row.status,
        createdAt: row.created_at,
        ...(row.profile_id === profileId
          ? {
              listId: row.list_id,
              items: JSON.parse(
                (
                  db
                    .prepare("SELECT items FROM shopping_list_operations WHERE id = ?")
                    .get(row.id) as { items: string }
                ).items,
              ) as string[],
            }
          : { requiresOwnerReview: true }),
      }));
    },
    suggestShoppingListPin(profileId: string) {
      const operation = db
        .prepare(
          "INSERT INTO shopping_list_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(`pin_suggestion:${profileId}`, "true");
      return operation.changes === 1;
    },
    shoppingListPinSuggested(profileId: string): boolean {
      return (
        db
          .prepare("SELECT value FROM shopping_list_settings WHERE key = ?")
          .get(`pin_suggestion:${profileId}`)?.value === "true"
      );
    },
    dismissShoppingListPinSuggestion(profileId: string): void {
      db.prepare("DELETE FROM shopping_list_settings WHERE key = ?").run(
        `pin_suggestion:${profileId}`,
      );
    },
    shoppingListSettings() {
      return {
        enabled:
          db.prepare("SELECT value FROM shopping_list_settings WHERE key = 'enabled'").get()
            ?.value === "true",
        profiles: db
          .prepare(
            "SELECT p.username, COALESCE(a.access, 'none') AS access FROM profiles p LEFT JOIN shopping_list_access a ON p.id = a.profile_id WHERE p.id <> 'owner' ORDER BY p.username",
          )
          .all() as { username: string; access: ShoppingListAccess }[],
      };
    },
    hostUpdateSettings() {
      return {
        enabled:
          db.prepare("SELECT value FROM host_update_settings WHERE key = 'enabled'").get()
            ?.value === "true",
        dismissedVersion:
          db.prepare("SELECT value FROM host_update_settings WHERE key = 'dismissed_version'").get()
            ?.value ?? null,
        lastCheck: (() => {
          const value = db
            .prepare("SELECT value FROM host_update_settings WHERE key = 'last_check'")
            .get()?.value;
          if (typeof value !== "string") return null;
          try {
            return JSON.parse(value) as {
              version: string | null;
              notes: string | null;
              checkedAt: string;
              error?: string;
            };
          } catch {
            return null;
          }
        })(),
      };
    },
    saveHostReleaseCheck(result: {
      version: string | null;
      notes: string | null;
      checkedAt: string;
      error?: string;
    }): void {
      db.prepare(
        "INSERT INTO host_update_settings(key, value) VALUES ('last_check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(JSON.stringify(result));
    },
    setHostUpdateChecks(enabled: boolean): void {
      db.prepare(
        "INSERT INTO host_update_settings(key, value) VALUES ('enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(enabled ? "true" : "false");
    },
    dismissHostUpdate(version: string): void {
      db.prepare(
        "INSERT INTO host_update_settings(key, value) VALUES ('dismissed_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(version);
    },
    voiceProviderSelection(): {
      selectedProviderId: string | null;
      previousProviderId: string | null;
    } {
      const selected = db
        .prepare("SELECT value FROM voice_provider_settings WHERE key = 'selected_provider_id'")
        .get()?.value;
      const previous = db
        .prepare("SELECT value FROM voice_provider_settings WHERE key = 'previous_provider_id'")
        .get()?.value;
      return {
        selectedProviderId: typeof selected === "string" && selected.length > 0 ? selected : null,
        previousProviderId: typeof previous === "string" && previous.length > 0 ? previous : null,
      };
    },
    saveVoiceProviderSelection(selection: {
      selectedProviderId: string | null;
      previousProviderId: string | null;
    }): void {
      const upsert = db.prepare(
        "INSERT INTO voice_provider_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      const remove = db.prepare("DELETE FROM voice_provider_settings WHERE key = ?");
      if (selection.selectedProviderId === null) remove.run("selected_provider_id");
      else upsert.run("selected_provider_id", selection.selectedProviderId);
      if (selection.previousProviderId === null) remove.run("previous_provider_id");
      else upsert.run("previous_provider_id", selection.previousProviderId);
    },
    async create(ownerToken: string, username: string, password: string) {
      const hash = await passwordHash(password);
      if (authenticate(ownerToken)?.id !== OWNER_ID) {
        return false;
      }
      return (
        db
          .prepare("INSERT OR IGNORE INTO profiles VALUES (?, ?, ?, 1)")
          .run(randomBytes(16).toString("hex"), username, hash).changes === 1
      );
    },
    async reset(ownerToken: string, username: string, password: string) {
      const hash = await passwordHash(password);
      if (authenticate(ownerToken)?.id !== OWNER_ID) {
        return false;
      }
      const account = byUsername(username);
      if (account === undefined || account.id === OWNER_ID) {
        return false;
      }
      replacePassword(account.id, hash, 1);
      return true;
    },
    async changePassword(token: string, password: string) {
      const account = authenticate(token);
      if (account === undefined || (await matches(password, account.hash))) {
        return undefined;
      }
      const hash = await passwordHash(password);
      if (authenticate(token)?.hash !== account.hash) {
        return undefined;
      }
      replacePassword(account.id, hash, 0);
      return issueSession({ ...account, hash, temporary: 0 });
    },
    close: () => {
      db.close();
    },
  };
  // An answer from the Approvals inbox applies or denies the Shopping List batch in its transaction.
  store.approvals.settleWith("shopping_list_batch", (operationId, decision, profileId) => {
    const result = store.applyShoppingListDecision(
      profileId,
      operationId,
      decision === "reject" ? "deny" : decision,
    );
    return result === undefined ? "refused" : result ? "applied" : "denied";
  });
  moveShoppingListPolicyToRules(db, store.approvals);
  return store;

  function replacePassword(id: string, hash: string, temporary: number): void {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE profiles SET hash = ?, temporary = ? WHERE id = ?").run(
        hash,
        temporary,
        id,
      );
      db.prepare("DELETE FROM profile_sessions WHERE profile_id = ?").run(id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

/**
 * Moves the Shopping List's own Agent policy onto the shared Approval rules, once, as Alfred:
 * - its Owner-explicit switch becomes Owner explicit Approval on the batch Tool;
 * - "standing" mode lets Profiles grant Standing Approval for the batch Tool;
 * - "automatic" mode is dropped, so its batches ask;
 * - per-list Standing grants are removed rather than widened to every list, and each Profile that
 *   had one in force sees a one-time notice to grant again.
 * The dropped mode and each Profile's removed grants are recorded in the rule history as Alfred's,
 * in the same transaction that marks the migration done. Each rule change is a no-op when already
 * made, so an interrupted run completes on the next start without recording anything twice.
 */
function moveShoppingListPolicyToRules(db: DatabaseSync, approvals: ApprovalStore): void {
  const migration = "agent_policy_moved_to_rules";
  if (
    db.prepare("SELECT 1 FROM shopping_list_migrations WHERE name = ?").get(migration) !== undefined
  ) {
    return;
  }
  const setting = (key: string) =>
    (
      db.prepare("SELECT value FROM shopping_list_settings WHERE key = ?").get(key) as
        { value: string } | undefined
    )?.value;
  const standingMode = setting("agent_policy") === "standing";
  const automaticMode = setting("agent_policy") === "automatic";
  if (setting("owner_explicit") === "true") {
    approvals.change("alfred", {
      kind: "owner_explicit",
      tool: SHOPPING_BATCH_TOOL.name,
      required: true,
    });
  }
  if (standingMode) {
    approvals.change("alfred", {
      kind: "standing_allowed",
      tool: SHOPPING_BATCH_TOOL.name,
      allowed: true,
    });
  }
  const hasGrants =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shopping_list_standing_grants'",
      )
      .get() !== undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (automaticMode) {
      approvals.recordAlfredChange(
        SHOPPING_BATCH_TOOL.name,
        "shopping_list_automatic",
        null,
        true,
        false,
      );
    }
    if (hasGrants) {
      const holders = db
        .prepare(
          "SELECT DISTINCT profile_id FROM shopping_list_standing_grants ORDER BY profile_id",
        )
        .all() as unknown as { profile_id: string }[];
      for (const { profile_id: profileId } of holders) {
        approvals.recordAlfredChange(
          SHOPPING_BATCH_TOOL.name,
          "standing_approval",
          profileId,
          true,
          false,
        );
      }
      // Grants outside "standing" mode never applied, so only those in force earn a notice.
      if (standingMode) {
        db.prepare(
          `INSERT OR IGNORE INTO shopping_list_settings (key, value)
           SELECT DISTINCT ? || profile_id, 'true' FROM shopping_list_standing_grants`,
        ).run(REGRANT_NOTICE);
      }
      db.exec("DROP TABLE shopping_list_standing_grants");
    }
    db.exec("DELETE FROM shopping_list_settings WHERE key IN ('agent_policy', 'owner_explicit')");
    db.prepare("INSERT INTO shopping_list_migrations VALUES (?)").run(migration);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function insertShoppingListItems(db: DatabaseSync, listId: string, items: string[]): void {
  const insert = db.prepare(
    "INSERT INTO shopping_list_entries VALUES (?, ?, ?, 0, COALESCE((SELECT MAX(position) + 1 FROM shopping_list_entries WHERE list_id = ?), 0))",
  );
  for (const text of items) insert.run(randomUUID(), listId, text, listId);
}

/** Agent names compare case-insensitively, as one Unicode form. */
function agentNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

export type ProfileStore = ReturnType<typeof openProfiles>;

/** One of a Profile's Agents as the daemon serves it: who it is and its Thread with the Profile. */
export interface AgentListing {
  /** `main`, or the Subagent's id. */
  id: string;
  kind: AgentKind;
  /** The name in the Agent's definition; a saved appearance may rename it. */
  name: string;
  description: string;
  /** The Main Agent Thread, or the Subagent's direct Thread. */
  threadId: string;
  /** The catalog Tools the Agent has, from the Modules and Connectors its definition names. */
  tools: readonly string[];
  /** A Subagent the Main Agent may ask: its read-only Thread of the Main Agent Thread's questions. */
  delegatedThreadId?: string;
}

/** The Agent a Thread belongs to, and the Main Agent Thread it answers when delegated. */
export interface ThreadAgent {
  agent: AgentListing;
  delegatedFrom?: string;
  /** Set for a Trigger's Thread, which is read-only. */
  trigger?: true;
}

export interface ProfileAccess {
  store: ProfileStore;
  /** Every Profile's photos and files; without it, messages can't carry Attachments. */
  attachments?: AttachmentStore;
  /** Runs each Profile's Triggers on their schedules, and with Run now. */
  triggers?: TriggerScheduler;
  /** The named Connector events a Profile may pick, and recording what exists when one is set up. */
  triggerEvents?: {
    directory: EventDirectory;
    baseline(trigger: StoredTrigger): Promise<void>;
  };
  /** The webhook source: tokens for webhook Triggers and the calls that run them. */
  triggerWebhooks?: TriggerWebhooks;
  /** The clock Triggers run by, for the times their runs and changes are stamped with. */
  triggerClock?: ConnectorClock;
  /** The runtime of one Agent of the Profile: its Main Agent unless `agentId` names a Subagent. */
  runtimeFor(profileId: string, agentId?: string): Promise<AgentRuntime>;
  /** The Profile's Agents, Main Agent first. A Profile never sees another Profile's Agents. */
  agentsOf(profileId: string): AgentListing[];
  /** Which of the Profile's Agents owns `threadId`, and which Thread it answers when delegated. */
  agentOfThread(profileId: string, threadId: string): ThreadAgent | undefined;
  waitForIdle?(): Promise<void>;
  /** The Connectors page's view of every Connector; absent when the daemon has no Connectors. */
  connectors?: ConnectorsView;
  /** The Owner's changes to the Connectors; absent when the daemon is not set up to write them. */
  connectorAdmin?: ConnectorAdmin;
  /** The names of the Subagents, of any Profile, whose definitions name the Connector `id`. */
  subagentsNaming?(connectorId: string): string[];
  close(): Promise<void>;
}

/** What the Owner's Connectors page reads. */
export interface ConnectorsView {
  /** Every Connector now, built-in ones first, with the error from the last read of the file. */
  list(): ConnectorsList;
}
