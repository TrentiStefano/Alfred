import type { IncomingMessage } from "node:http";
import {
  AgentAppearanceSchema,
  ProfileCredentialsSchema,
  ProfilePasswordSchema,
  ProfileSessionTokenSchema,
  ShoppingListItemChangeSchema,
  ShoppingListAccessSchema,
} from "@alfred/protocol";
import type { ProfileStore } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 4096) {
      return undefined;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function profileHttp(store: ProfileStore) {
  let workInProgress = 0;
  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const token = ProfileSessionTokenSchema.safeParse(req.headers.authorization?.slice(7));
    const bearer =
      req.headers.authorization?.startsWith("Bearer ") === true && token.success ? token.data : "";
    const profile = store.profile(bearer);
    const unauthorized = () => {
      reply(401, { error: "unauthorized" });
    };
    const method = req.method;

    if (path === "/auth/shopping-list" && (method === "GET" || method === "POST")) {
      let identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      if (!store.shoppingListEnabled()) {
        reply(404, { error: "module_disabled" });
        return;
      }
      const currentSharedAccess = () =>
        identity!.owner ? "edit" : store.shoppingListAccess(identity!.id);
      const snapshot = () => {
        const sharedAccess = currentSharedAccess();
        const lists = store.shoppingListSummaries(identity!.id, sharedAccess);
        const activeListId = store.shoppingListActive(identity!.id, sharedAccess);
        const access =
          activeListId === null ? "none" : store.shoppingListAccessFor(identity!.id, activeListId);
        return {
          enabled: true,
          access,
          pinned: store.shoppingListPinned(identity!.id),
          lists,
          activeListId,
          items: activeListId === null ? [] : store.shoppingListItems(activeListId),
        };
      };
      if (method === "GET") {
        reply(200, snapshot());
        return;
      }
      const body = await readJson(req);
      identity = store.identity(bearer);
      if (identity === undefined || !store.shoppingListEnabled()) {
        unauthorized();
        return;
      }
      if (
        body !== null &&
        typeof body === "object" &&
        "pinned" in body &&
        typeof body.pinned === "boolean"
      ) {
        store.setShoppingListPinned(identity.id, body.pinned);
        reply(200, { pinned: body.pinned });
        return;
      }
      const change = ShoppingListItemChangeSchema.safeParse(body);
      if (!change.success) {
        reply(400, { error: "invalid_item_change" });
        return;
      }
      if (change.data.action === "create_list") {
        store.createPrivateShoppingList(identity.id, change.data.name);
        reply(200, snapshot());
        return;
      }
      if (change.data.action === "select_list") {
        if (!store.setShoppingListActive(identity.id, change.data.listId)) {
          reply(404, { error: "access_denied" });
          return;
        }
        reply(200, snapshot());
        return;
      }
      const targetListId =
        "listId" in change.data && change.data.listId !== undefined ? change.data.listId : "shared";
      const listAccess = store.shoppingListAccessFor(identity.id, targetListId);
      if (listAccess === "none") {
        reply(404, { error: "access_denied" });
        return;
      }
      if (listAccess !== "edit") {
        reply(403, { error: "access_denied" });
        return;
      }
      if (!store.changeShoppingList(targetListId, change.data)) {
        reply(404, { error: "item_not_found" });
        return;
      }
      reply(200, snapshot());
      return;
    }
    if (path === "/auth/shopping-list/settings" && (method === "GET" || method === "POST")) {
      const identity = store.identity(bearer);
      if (identity === undefined || !identity.owner) {
        unauthorized();
        return;
      }
      if (method === "GET") {
        reply(200, store.shoppingListSettings());
        return;
      }
      const body = await readJson(req);
      const currentIdentity = store.identity(bearer);
      if (currentIdentity === undefined || !currentIdentity.owner) {
        unauthorized();
        return;
      }
      if (
        body === null ||
        typeof body !== "object" ||
        !("enabled" in body) ||
        typeof body.enabled !== "boolean"
      ) {
        reply(400, { error: "invalid_settings" });
        return;
      }
      if ("username" in body || "access" in body) {
        if (!("username" in body) || typeof body.username !== "string" || !("access" in body)) {
          reply(400, { error: "invalid_settings" });
          return;
        }
        const access = ShoppingListAccessSchema.safeParse(body.access);
        if (!access.success) {
          reply(400, { error: "invalid_settings" });
          return;
        }
        if (!store.setShoppingListAccess(body.username, access.data)) {
          reply(404, { error: "profile_not_found" });
          return;
        }
      }
      store.setShoppingListEnabled(body.enabled);
      reply(200, store.shoppingListSettings());
      return;
    }

    const managedAgent =
      /^\/auth\/profiles\/([a-zA-Z0-9._-]{1,64})\/agents\/main\/appearance$/.exec(path);
    if (
      (path === "/auth/agents/main/appearance" || managedAgent !== null) &&
      (method === "GET" || method === "POST")
    ) {
      const body = method === "POST" ? await readJson(req) : undefined;
      const target = store.appearanceProfile(bearer, managedAgent?.[1]);
      if (target === "unauthorized") unauthorized();
      else if (target === "not_found") reply(404, { error: target });
      else if (method === "GET") reply(200, store.mainAgentAppearance(target.id));
      else {
        const appearance = AgentAppearanceSchema.safeParse(body);
        if (!appearance.success) reply(400, { error: "invalid_agent_appearance" });
        else if (!store.saveMainAgentAppearance(target.id, appearance.data)) {
          reply(409, { error: "duplicate_agent_name" });
        } else reply(200, appearance.data);
      }
      return;
    }

    if (method === "GET" && path === "/auth/session") {
      if (profile === undefined) unauthorized();
      else reply(200, profile);
      return;
    }
    if (method === "POST" && path === "/auth/sign-out") {
      store.signOut(bearer);
      reply(200, {});
      return;
    }
    if (method === "GET" && path === "/auth/profiles") {
      if (profile?.owner === true && !profile.passwordChangeRequired) reply(200, store.list());
      else unauthorized();
      return;
    }
    if (method !== "POST") {
      reply(404, { error: "not_found" });
      return;
    }
    if (workInProgress >= 4) {
      reply(429, { error: "try_again" });
      return;
    }
    workInProgress += 1;
    try {
      if (path === "/auth/sign-in") {
        const credentials = ProfileCredentialsSchema.safeParse(await readJson(req));
        if (!credentials.success) {
          unauthorized();
          return;
        }
        const session = await store.signIn(credentials.data.username, credentials.data.password);
        if (session === undefined) unauthorized();
        else reply(200, session);
        return;
      }
      if (profile === undefined) {
        unauthorized();
        return;
      }
      if (path === "/auth/password") {
        const parsed = ProfilePasswordSchema.safeParse(await readJson(req));
        const session = parsed.success
          ? await store.changePassword(bearer, parsed.data.password)
          : undefined;
        if (session === undefined) reply(400, { error: "password_rejected" });
        else reply(200, session);
        return;
      }
      if (!profile.owner || profile.passwordChangeRequired) {
        unauthorized();
        return;
      }
      if (path === "/auth/profiles" || path === "/auth/reset") {
        const parsed = ProfileCredentialsSchema.safeParse(await readJson(req));
        if (
          !parsed.success ||
          !ProfilePasswordSchema.safeParse({ password: parsed.data.password }).success
        ) {
          reply(400, { error: "invalid_credentials" });
          return;
        }
        const { username, password } = parsed.data;
        const success =
          path === "/auth/profiles"
            ? await store.create(bearer, username, password)
            : await store.reset(bearer, username, password);
        reply(success ? 200 : 409, success ? {} : { error: "profile_change_rejected" });
        return;
      }
      reply(404, { error: "not_found" });
    } finally {
      workInProgress -= 1;
    }
  };
}
