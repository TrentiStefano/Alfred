import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  AgentAppearanceSchema,
  ProfileCredentialsSchema,
  ProfilePasswordSchema,
  type AgentAppearance,
  type Profile,
  type ShoppingListAccess,
  type ShoppingListItem,
} from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";

const derive = promisify(scrypt);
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
    owner: account.id === "owner",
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

export function openProfiles(path: string) {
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
    CREATE TABLE IF NOT EXISTS shopping_list_access (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id), access TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_list_items (
      id TEXT PRIMARY KEY, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_list_pages (
      profile_id TEXT PRIMARY KEY REFERENCES profiles(id), pinned INTEGER NOT NULL DEFAULT 0
    );
  `);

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

  return {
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
    profile(token: string) {
      const account = authenticate(token);
      return account === undefined ? undefined : publicProfile(account);
    },
    identity(token: string) {
      const account = authenticate(token);
      return account === undefined || account.temporary !== 0
        ? undefined
        : { id: account.id, owner: account.id === "owner" };
    },
    appearanceProfile(token: string, username: string | undefined) {
      const account = authenticate(token);
      if (account === undefined || account.temporary !== 0) return "unauthorized";
      if (username === undefined || username === account.username) return { id: account.id };
      if (account.id !== "owner") return "unauthorized";
      const target = byUsername(username);
      return target === undefined ? "not_found" : { id: target.id };
    },
    mainAgentAppearance(profileId: string): AgentAppearance | null {
      const row = db
        .prepare(
          `SELECT name, avatar_id AS avatarId, ink FROM agent_appearances
           WHERE profile_id = ? AND agent_id = 'main'`,
        )
        .get(profileId);
      return row === undefined ? null : AgentAppearanceSchema.parse(row);
    },
    saveMainAgentAppearance(profileId: string, appearance: AgentAppearance): boolean {
      const { name, avatarId, ink } = appearance;
      const nameKey = name.normalize("NFC").toLowerCase();
      return (
        db
          .prepare(
            `INSERT INTO agent_appearances (profile_id, agent_id, name, name_key, avatar_id, ink)
             SELECT ?, 'main', ?, ?, ?, ?
             WHERE NOT EXISTS (
               SELECT 1 FROM agent_appearances
               WHERE profile_id = ? AND name_key = ? AND agent_id <> 'main'
             )
             ON CONFLICT (profile_id, agent_id) DO UPDATE SET
               name = excluded.name, name_key = excluded.name_key,
               avatar_id = excluded.avatar_id, ink = excluded.ink`,
          )
          .run(profileId, name, nameKey, avatarId, ink, profileId, nameKey).changes === 1
      );
    },
    signOut(token: string): void {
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
      if (account === undefined || account.id === "owner") return false;
      if (access === "none")
        db.prepare("DELETE FROM shopping_list_access WHERE profile_id = ?").run(account.id);
      else
        db.prepare(
          "INSERT INTO shopping_list_access VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET access = excluded.access",
        ).run(account.id, access);
      return true;
    },
    shoppingListItems(): ShoppingListItem[] {
      return (
        db
          .prepare("SELECT id, text, checked FROM shopping_list_items ORDER BY position, id")
          .all() as { id: string; text: string; checked: number }[]
      ).map((item) => ({ id: item.id, text: item.text, checked: item.checked === 1 }));
    },
    changeShoppingList(
      change:
        | { action: "add"; text: string }
        | { action: "edit"; id: string; text: string }
        | { action: "check"; id: string; checked: boolean }
        | { action: "remove"; id: string },
    ): boolean {
      if (change.action === "add") {
        db.prepare(
          "INSERT INTO shopping_list_items VALUES (?, ?, 0, COALESCE((SELECT MAX(position) + 1 FROM shopping_list_items), 0))",
        ).run(randomUUID(), change.text);
        return true;
      }
      if (change.action === "edit")
        return (
          db
            .prepare("UPDATE shopping_list_items SET text = ? WHERE id = ?")
            .run(change.text, change.id).changes === 1
        );
      if (change.action === "check")
        return (
          db
            .prepare("UPDATE shopping_list_items SET checked = ? WHERE id = ?")
            .run(Number(change.checked), change.id).changes === 1
        );
      return (
        db.prepare("DELETE FROM shopping_list_items WHERE id = ?").run(change.id).changes === 1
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
        "INSERT INTO shopping_list_pages VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET pinned = excluded.pinned",
      ).run(profileId, Number(pinned));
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
    async create(ownerToken: string, username: string, password: string) {
      const hash = await passwordHash(password);
      if (authenticate(ownerToken)?.id !== "owner") {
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
      if (authenticate(ownerToken)?.id !== "owner") {
        return false;
      }
      const account = byUsername(username);
      if (account === undefined || account.id === "owner") {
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

export type ProfileStore = ReturnType<typeof openProfiles>;

export interface ProfileAccess {
  store: ProfileStore;
  runtimeFor(profileId: string): Promise<AgentRuntime>;
  close(): Promise<void>;
}
