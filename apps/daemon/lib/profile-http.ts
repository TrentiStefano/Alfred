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

/** The request's Profile session token, or "" when it has none. */
export function bearerToken(req: IncomingMessage): string {
  const token = ProfileSessionTokenSchema.safeParse(req.headers.authorization?.slice(7));
  return req.headers.authorization?.startsWith("Bearer ") === true && token.success
    ? token.data
    : "";
}

export async function readJson(req: IncomingMessage, maxBytes = 4096): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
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

    const draftSurface = (
      draft: { id: string; listId: string | null; items: string[]; status: string },
      profileId: string,
    ) => {
      const lists = store.eligibleShoppingLists(profileId);
      const surfaceId = `${draft.id}-${draft.status}`;
      const button = (id: string, label: string, name: string, listId?: string) => ({
        id,
        component: "Button",
        child: label,
        action: { event: { name, context: listId === undefined ? {} : { listId } } },
      });
      const text = (id: string, value: string) => ({ id, component: "Text", text: value });
      const cancel = button("cancel", "cancel-label", "cancel");
      const components: Record<string, unknown>[] = [
        {
          id: "root",
          component: "Column",
          children:
            draft.status === "picker"
              ? ["title", ...lists.map((list) => `list-${list.id}`), "cancel"]
              : ["title", "destination", "items", "submit", "cancel"],
        },
        text(
          "title",
          draft.status === "picker" ? "Choose a Shopping List" : "Review Shopping List batch",
        ),
      ];
      if (draft.status === "picker") {
        for (const list of lists) {
          components.push(button(`list-${list.id}`, `list-label-${list.id}`, "select", list.id));
          components.push(text(`list-label-${list.id}`, list.name));
        }
        components.push(cancel, text("cancel-label", "Cancel"));
      } else {
        const destination = lists.find((list) => list.id === draft.listId);
        components.push(text("destination", destination?.name ?? "Unavailable list"));
        components.push({
          id: "items",
          component: "TextField",
          value: { "@path": "/itemsText" },
          usageHint: "multiline",
        });
        components.push({
          id: "submit",
          component: "Button",
          child: "submit-label",
          action: {
            event: {
              name: "submit",
              context: { itemsText: { "@path": "/itemsText" } },
            },
          },
        });
        components.push(
          text("submit-label", "Submit batch"),
          cancel,
          text("cancel-label", "Cancel"),
        );
      }
      return {
        createSurface: {
          surfaceId,
          catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
          components,
          dataModel: { itemsText: draft.items.join("\n"), listId: draft.listId },
        },
        version: "1.0",
      };
    };

    if (path === "/auth/shopping-list/drafts" && method === "GET") {
      const identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      reply(200, {
        surfaces: store
          .shoppingListDrafts(identity.id)
          .map((draft) => ({ ...draft, surface: draftSurface(draft, identity.id) })),
      });
      return;
    }
    const draftRoute = /^\/auth\/shopping-list\/drafts\/([a-zA-Z0-9-]{36})$/.exec(path);
    if (draftRoute !== null && method === "POST") {
      const identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      const body = await readJson(req, 131_072);
      const currentIdentity = store.identity(bearer);
      if (currentIdentity === undefined || !store.shoppingListEnabled()) {
        unauthorized();
        return;
      }
      if (
        body === null ||
        typeof body !== "object" ||
        !("version" in body) ||
        body.version !== "1.0" ||
        !("action" in body) ||
        typeof body.action !== "object" ||
        body.action === null
      ) {
        reply(400, { error: "invalid_a2ui_action" });
        return;
      }
      const verifiedIdentity = store.identity(bearer);
      if (verifiedIdentity === undefined || verifiedIdentity.id !== currentIdentity.id) {
        unauthorized();
        return;
      }
      const envelope = body.action as Record<string, unknown>;
      const context = envelope.context;
      if (
        typeof envelope.surfaceId !== "string" ||
        typeof envelope.sourceComponentId !== "string" ||
        typeof envelope.name !== "string" ||
        !["select", "edit", "submit", "cancel"].includes(envelope.name) ||
        typeof context !== "object" ||
        context === null ||
        Array.isArray(context) ||
        Object.values(context).some((value) => typeof value !== "string") ||
        Object.keys(context).some((key) => key !== "listId" && key !== "itemsText")
      ) {
        reply(400, { error: "invalid_a2ui_action" });
        return;
      }
      const drafts = store.shoppingListDrafts(currentIdentity.id);
      const draft = drafts.find((item) => item.id === draftRoute[1]);
      if (draft === undefined || envelope.surfaceId !== `${draft.id}-${draft.status}`) {
        reply(409, { error: "stale_or_unauthorized_draft" });
        return;
      }
      const values = context as Record<string, string>;
      const name = envelope.name as "select" | "edit" | "submit" | "cancel";
      const source = envelope.sourceComponentId;
      if (
        (name === "select" && !source.startsWith("list-")) ||
        (name === "cancel" && source !== "cancel") ||
        (name === "submit" && source !== "submit") ||
        (name === "edit" && source !== "items")
      ) {
        reply(400, { error: "invalid_a2ui_action" });
        return;
      }
      const result = store.transitionShoppingListDraft(
        currentIdentity.id,
        draft.id,
        name,
        values.listId,
        values.itemsText?.split("\n"),
      );
      if (result === undefined) {
        reply(409, { error: "stale_or_unauthorized_draft" });
        return;
      }
      const surfaceDraft = store
        .shoppingListDrafts(currentIdentity.id)
        .find((item) => item.id === draftRoute[1]);
      reply(200, {
        ...result,
        ...(surfaceDraft === undefined
          ? {}
          : { surface: draftSurface(surfaceDraft, currentIdentity.id) }),
      });
      return;
    }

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
      const currentSharedAccess = (profileId: string, owner: boolean) =>
        owner ? "edit" : store.shoppingListAccess(profileId);
      const snapshot = (profileId: string, owner: boolean) => {
        const sharedAccess = currentSharedAccess(profileId, owner);
        const lists = store.shoppingListSummaries(profileId, sharedAccess);
        const activeListId = store.shoppingListActive(profileId, sharedAccess);
        const access =
          activeListId === null ? "none" : store.shoppingListAccessFor(profileId, activeListId);
        return {
          enabled: true,
          access,
          pinned: store.shoppingListPinned(profileId),
          pinSuggested: store.shoppingListPinSuggested(profileId),
          standingApproval:
            activeListId === null
              ? false
              : store.shoppingListStandingGranted(profileId, activeListId),
          standingApprovalAvailable:
            access === "edit" && store.shoppingListAgentPolicy().mode === "standing",
          lists,
          activeListId,
          items: activeListId === null ? [] : store.shoppingListItems(activeListId),
        };
      };
      if (method === "GET") {
        reply(200, snapshot(identity.id, identity.owner));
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
        store.dismissShoppingListPinSuggestion(identity.id);
        reply(200, { pinned: body.pinned });
        return;
      }
      if (
        body !== null &&
        typeof body === "object" &&
        "dismissPinSuggestion" in body &&
        body.dismissPinSuggestion === true
      ) {
        store.dismissShoppingListPinSuggestion(identity.id);
        reply(200, { pinSuggested: false });
        return;
      }
      const change = ShoppingListItemChangeSchema.safeParse(body);
      if (!change.success) {
        reply(400, { error: "invalid_item_change" });
        return;
      }
      if (change.data.action === "create_list") {
        store.createPrivateShoppingList(identity.id, change.data.name);
        reply(200, snapshot(identity.id, identity.owner));
        return;
      }
      if (change.data.action === "select_list") {
        if (!store.setShoppingListActive(identity.id, change.data.listId)) {
          reply(404, { error: "access_denied" });
          return;
        }
        reply(200, snapshot(identity.id, identity.owner));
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
      reply(200, snapshot(identity.id, identity.owner));
      return;
    }

    if (path === "/auth/shopping-list/standing" && method === "POST") {
      const identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      const body = await readJson(req);
      if (
        body === null ||
        typeof body !== "object" ||
        !("granted" in body) ||
        typeof body.granted !== "boolean" ||
        !("listId" in body) ||
        typeof body.listId !== "string"
      ) {
        reply(400, { error: "invalid_standing_approval" });
        return;
      }
      if (!store.shoppingListEnabled() || store.shoppingListAgentPolicy().mode !== "standing") {
        reply(409, { error: "standing_approval_unavailable" });
        return;
      }
      const granted = store.setShoppingListStandingGranted(identity.id, body.listId, body.granted);
      if (body.granted && !granted) {
        reply(403, { error: "access_denied" });
        return;
      }
      reply(200, { granted });
      return;
    }
    if (path === "/auth/shopping-list/settings" && (method === "GET" || method === "POST")) {
      const identity = store.identity(bearer);
      if (identity === undefined || !identity.owner) {
        unauthorized();
        return;
      }
      if (method === "GET") {
        reply(200, {
          ...store.shoppingListSettings(),
          agentPolicy: store.shoppingListAgentPolicy(),
        });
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
      if ("agentPolicy" in body) {
        if (body.agentPolicy === null || typeof body.agentPolicy !== "object") {
          reply(400, { error: "invalid_settings" });
          return;
        }
        const policy = body.agentPolicy as Record<string, unknown>;
        if (
          !["explicit", "automatic", "standing"].includes(String(policy.mode)) ||
          typeof policy.ownerExplicit !== "boolean"
        ) {
          reply(400, { error: "invalid_settings" });
          return;
        }
        store.setShoppingListAgentPolicy(
          policy.mode as "explicit" | "automatic" | "standing",
          policy.ownerExplicit,
        );
      }
      store.setShoppingListEnabled(body.enabled);
      reply(200, { ...store.shoppingListSettings(), agentPolicy: store.shoppingListAgentPolicy() });
      return;
    }

    if (path === "/auth/shopping-list/operations" && method === "GET") {
      const identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      reply(200, { operations: store.shoppingListOperations(identity.id, identity.owner) });
      return;
    }
    const operationRoute = /^\/auth\/shopping-list\/operations\/([a-zA-Z0-9-]{36})$/.exec(path);
    if (operationRoute !== null && method === "POST") {
      const identity = store.identity(bearer);
      if (identity === undefined) {
        unauthorized();
        return;
      }
      const body = await readJson(req);
      if (
        body === null ||
        typeof body !== "object" ||
        !("decision" in body) ||
        !["approve", "deny", "cancel"].includes(String(body.decision))
      ) {
        reply(400, { error: "invalid_decision" });
        return;
      }
      const accepted = store.resolveShoppingListOperation(
        identity.id,
        operationRoute[1] ?? "",
        body.decision as "approve" | "deny" | "cancel",
      );
      reply(accepted ? 200 : 409, { resolved: accepted });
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
