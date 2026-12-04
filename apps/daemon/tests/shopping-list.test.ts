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
      server = await startDaemonServer({
        host: "127.0.0.1",
        port: 0,
        profiles: {
          store,
          runtimeFor: async () => createStubAgentRuntime(),
          close: async () => store.close(),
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
});
