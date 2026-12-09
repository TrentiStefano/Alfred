import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileSessionSchema } from "@alfred/protocol";
import {
  createStubAgentRuntime,
  openProfiles,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

describe("shared Shopping List HTTP boundary", () => {
  let server: DaemonServer | undefined;
  let directory: string | undefined;
  function required<T>(value: T | null | undefined, label: string): T {
    if (value === undefined || value === null) throw new Error(`${label} is missing.`);
    return value;
  }
  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("enforces grants, edits shared state, and restores it with Profile pins after restart", async () => {
    directory = mkdtempSync(join(tmpdir(), "alfred-shopping-"));
    const database = join(directory, "profiles.sqlite");
    const ownerCredentials = { username: "owner", password: "a-secure-owner-password" };
    const guestCredentials = { username: "guest", password: "a-secure-guest-password" };
    const start = async () => {
      const store = openProfiles(database);
      const mainAgent = {
        id: "main",
        kind: "main" as const,
        name: "Alfred",
        description: "",
        threadId: "main",
        tools: [],
      };
      server = await startDaemonServer({
        host: "127.0.0.1",
        port: 0,
        profiles: {
          store,
          runtimeFor: () => Promise.resolve(createStubAgentRuntime()),
          agentsOf: () => [mainAgent],
          agentOfThread: (_profileId, threadId) =>
            threadId === "main" ? { agent: mainAgent } : undefined,
          close: () => {
            store.close();
            return Promise.resolve();
          },
        },
      });
      return server;
    };
    const first = await start();
    const request = async (path: string, token?: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${String(first.port)}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const setup = openProfiles(database);
    await setup.bootstrap(ownerCredentials.username, ownerCredentials.password);
    setup.close();
    const owner = ProfileSessionSchema.parse(
      await (await request("/auth/sign-in", undefined, ownerCredentials)).json(),
    );
    const profileStore = openProfiles(database);
    await profileStore.create(owner.token, guestCredentials.username, guestCredentials.password);
    profileStore.close();
    const temporary = ProfileSessionSchema.parse(
      await (await request("/auth/sign-in", undefined, guestCredentials)).json(),
    );
    const guest = ProfileSessionSchema.parse(
      await (
        await request("/auth/password", temporary.token, {
          password: "another-secure-guest-password",
        })
      ).json(),
    );
    expect((await request("/auth/shopping-list", owner.token)).status).toBe(404);
    expect((await request("/auth/shopping-list", guest.token)).status).toBe(404);
    expect(
      (await request("/auth/shopping-list/settings", owner.token, { enabled: true })).status,
    ).toBe(200);
    const privateListResponse = await request("/auth/shopping-list", guest.token, {
      action: "create_list",
      name: "Personal",
    });
    expect(privateListResponse.status).toBe(200);
    const privateList = (await privateListResponse.json()) as {
      activeListId: string;
      lists: { id: string; name: string; kind: string }[];
      items: { text: string }[];
    };
    expect(privateList.lists).toContainEqual({
      id: privateList.activeListId,
      name: "Personal",
      kind: "private",
    });
    expect(privateList.items).toEqual([]);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "add",
          text: "Private tea",
          listId: privateList.activeListId,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", owner.token, {
          action: "select_list",
          listId: privateList.activeListId,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request("/auth/shopping-list", owner.token, {
          action: "add",
          text: "Should stay private",
          listId: privateList.activeListId,
        })
      ).status,
    ).toBe(404);
    expect((await request("/auth/shopping-list", owner.token)).status).toBe(200);
    expect((await request("/auth/shopping-list", guest.token)).status).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "select_list",
          listId: "shared",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await request("/auth/shopping-list/settings", owner.token, {
          enabled: true,
          username: "guest",
          access: "view",
        })
      ).status,
    ).toBe(200);
    expect((await request("/auth/shopping-list", guest.token)).status).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "select_list",
          listId: "shared",
        })
      ).status,
    ).toBe(200);
    expect(
      (await request("/auth/shopping-list", guest.token, { action: "add", text: "Bread" })).status,
    ).toBe(403);
    expect((await request("/auth/shopping-list", guest.token, { pinned: true })).status).toBe(200);
    expect(
      (
        await request("/auth/shopping-list/settings", owner.token, {
          enabled: true,
          username: "guest",
          access: "edit",
        })
      ).status,
    ).toBe(200);
    const changed = await request("/auth/shopping-list", guest.token, {
      action: "add",
      text: "Milk",
    });
    expect(changed.status).toBe(200);
    const snapshot = (await changed.json()) as {
      items: { id: string; text: string; checked: boolean }[];
    };
    const item = snapshot.items[0];
    expect(item?.text).toBe("Milk");
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "check",
          id: item?.id,
          checked: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "edit",
          id: item?.id,
          text: "Oat milk",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "check",
          id: item?.id,
          checked: false,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "check",
          id: item?.id,
          checked: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list/settings", owner.token, {
          enabled: true,
          username: "guest",
          access: "none",
        })
      ).status,
    ).toBe(200);
    expect((await request("/auth/shopping-list", guest.token)).status).toBe(200);
    expect(
      (
        await request("/auth/shopping-list/settings", owner.token, {
          enabled: true,
          username: "guest",
          access: "view",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await request("/auth/shopping-list", guest.token, {
          action: "select_list",
          listId: privateList.activeListId,
        })
      ).status,
    ).toBe(200);
    await first.close();
    server = undefined;

    const restarted = await start();
    const afterRestart = await fetch(
      `http://127.0.0.1:${String(restarted.port)}/auth/shopping-list`,
      { headers: { authorization: `Bearer ${owner.token}` } },
    );
    expect(await afterRestart.json()).toMatchObject({
      items: [{ text: "Oat milk", checked: true }],
      pinned: false,
    });
    const guestAfterRestart = await fetch(
      `http://127.0.0.1:${String(restarted.port)}/auth/shopping-list`,
      { headers: { authorization: `Bearer ${guest.token}` } },
    );
    expect(await guestAfterRestart.json()).toMatchObject({
      access: "edit",
      activeListId: privateList.activeListId,
      items: [{ text: "Private tea", checked: false }],
      pinned: true,
    });
  });

  it("stores idempotent Agent batches under policy and rechecks access before Approval", async () => {
    directory = mkdtempSync(join(tmpdir(), "alfred-shopping-approval-"));
    const database = join(directory, "profiles.sqlite");
    const ownerCredentials = { username: "owner", password: "a-secure-owner-password" };
    const profileCredentials = { username: "profile", password: "a-secure-profile-password" };
    const store = openProfiles(database);
    const mainAgent = {
      id: "main",
      kind: "main" as const,
      name: "Alfred",
      description: "",
      threadId: "main",
      tools: [],
    };
    server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles: {
        store,
        runtimeFor: () => Promise.resolve(createStubAgentRuntime()),
        agentsOf: () => [mainAgent],
        agentOfThread: (_profileId, threadId) =>
          threadId === "main" ? { agent: mainAgent } : undefined,
        close: () => {
          store.close();
          return Promise.resolve();
        },
      },
    });
    const request = async (path: string, token?: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${String(required(server, "daemon server").port)}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    await store.bootstrap(ownerCredentials.username, ownerCredentials.password);
    const owner = ProfileSessionSchema.parse(
      await (await request("/auth/sign-in", undefined, ownerCredentials)).json(),
    );
    await store.create(owner.token, profileCredentials.username, profileCredentials.password);
    const tempProfile = ProfileSessionSchema.parse(
      await (await request("/auth/sign-in", undefined, profileCredentials)).json(),
    );
    const profile = ProfileSessionSchema.parse(
      await (
        await request("/auth/password", tempProfile.token, { password: "a-new-profile-password" })
      ).json(),
    );
    expect(
      (await request("/auth/shopping-list/settings", owner.token, { enabled: true })).status,
    ).toBe(200);
    const created = await request("/auth/shopping-list", profile.token, {
      action: "create_list",
      name: "Private",
    });
    const activeListId = ((await created.json()) as { activeListId: string }).activeListId;
    const profileId = required(store.identity(profile.token), "authenticated Profile").id;
    const pending = store.submitShoppingListBatch(
      profileId,
      "task-1:call-1",
      activeListId,
      ["Tea", "Rice"],
      false,
    );
    const approvedPending = required(pending, "pending batch");
    expect(approvedPending.status).toBe("pending");
    expect(store.shoppingListItems(activeListId)).toEqual([]);
    await expect(
      (await request("/auth/shopping-list/operations", profile.token)).json(),
    ).resolves.toMatchObject({ operations: [{ listId: activeListId, items: ["Tea", "Rice"] }] });
    expect(
      (
        await request(`/auth/shopping-list/operations/${approvedPending.id}`, profile.token, {
          decision: "approve",
        })
      ).status,
    ).toBe(200);
    expect(store.shoppingListItems(activeListId).map((item) => item.text)).toEqual(["Tea", "Rice"]);
    expect(
      required(
        store.submitShoppingListBatch(
          profileId,
          "task-1:call-1",
          activeListId,
          ["Tea", "Rice"],
          false,
        ),
        "replayed operation",
      ),
    ).toMatchObject({ id: approvedPending.id, deduplicated: true });

    await request("/auth/permissions/rules", owner.token, {
      kind: "owner_explicit",
      tool: "shopping_list_add_batch",
      required: true,
    });
    const ownerReview = store.submitShoppingListBatch(
      profileId,
      "task-2:call-1",
      activeListId,
      ["Private recipe"],
      false,
    );
    const ownerPending = required(ownerReview, "Owner review batch");
    const ownerQueue = (await (
      await request("/auth/shopping-list/operations", owner.token)
    ).json()) as { operations: Record<string, unknown>[] };
    expect(ownerQueue.operations[0]).toMatchObject({
      id: ownerPending.id,
      status: "pending",
      requiresOwnerReview: true,
    });
    expect(typeof ownerQueue.operations[0]?.createdAt).toBe("string");
    expect(JSON.stringify(ownerQueue)).not.toContain(activeListId);
    expect(
      (
        await request(`/auth/shopping-list/operations/${ownerPending.id}`, profile.token, {
          decision: "approve",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(`/auth/shopping-list/operations/${ownerPending.id}`, owner.token, {
          decision: "approve",
        })
      ).status,
    ).toBe(200);
    expect(store.shoppingListItems(activeListId).map((item) => item.text)).toEqual([
      "Tea",
      "Rice",
      "Private recipe",
    ]);

    await request("/auth/permissions/rules", owner.token, {
      kind: "owner_explicit",
      tool: "shopping_list_add_batch",
      required: false,
    });
    await request("/auth/permissions/rules", owner.token, {
      kind: "standing_allowed",
      tool: "shopping_list_add_batch",
      allowed: true,
    });
    expect(
      required(
        store.submitShoppingListBatch(
          profileId,
          "task-standing-1",
          activeListId,
          ["Scoped item"],
          false,
        ),
        "ungranted batch",
      ).status,
    ).toBe("pending");
    expect(
      (
        await request("/auth/permissions/rules", profile.token, {
          kind: "standing_approval",
          tool: "shopping_list_add_batch",
          granted: true,
        })
      ).status,
    ).toBe(200);
    const standing = required(
      store.submitShoppingListBatch(
        profileId,
        "task-standing-2",
        activeListId,
        ["Granted item"],
        false,
      ),
      "standing-approved batch",
    );
    expect(standing.status).toBe("approved");
    // A Standing Approval covers the Tool, not one list, but a batch sent for review still asks.
    const anotherList = store.createPrivateShoppingList(profileId, "Another");
    expect(
      required(
        store.submitShoppingListBatch(
          profileId,
          "task-standing-3",
          anotherList,
          ["Other list item"],
          false,
        ),
        "batch for another list",
      ).status,
    ).toBe("approved");
    expect(
      required(
        store.submitShoppingListBatch(
          profileId,
          "task-standing-4",
          activeListId,
          ["Needs review"],
          true,
        ),
        "batch sent for review",
      ).status,
    ).toBe("pending");
    expect(store.shoppingListItems(activeListId).map((item) => item.text)).toEqual([
      "Tea",
      "Rice",
      "Private recipe",
      "Granted item",
    ]);

    await request("/auth/shopping-list/settings", owner.token, {
      enabled: true,
      username: "profile",
      access: "edit",
    });
    const stale = required(
      store.submitShoppingListBatch(profileId, "task-3:call-1", "shared", ["No commit"], true),
      "stale batch",
    );
    await request("/auth/shopping-list/settings", owner.token, {
      enabled: true,
      username: "profile",
      access: "none",
    });
    expect(
      (
        await request(`/auth/shopping-list/operations/${stale.id}`, profile.token, {
          decision: "approve",
        })
      ).status,
    ).toBe(409);
    expect(store.shoppingListItems("shared")).toEqual([]);
  });
});
