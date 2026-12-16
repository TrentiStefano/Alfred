import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  ProfileSessionSchema,
  ProfileThemeStateSchema,
  createHelloMessage,
  parseDaemonMessage,
} from "@alfred/protocol";
import {
  createStubAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
  type ProfileAccess,
} from "../index.ts";

describe("per-Profile custom themes and cross-device WS sync", () => {
  const dirs: string[] = [];
  const servers: DaemonServer[] = [];
  const sockets: WebSocket[] = [];
  const stores: ProfileAccess[] = [];

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    for (const server of servers.splice(0)) await server.close();
    stores.splice(0);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function setup() {
    const dir = mkdtempSync(join(tmpdir(), "alfred-theme-test-"));
    dirs.push(dir);
    const profiles = openProfileRuntimes(dir, () => Promise.resolve(createStubAgentRuntime()));
    stores.push(profiles);
    await profiles.store.bootstrap("owner", "owner-pass-1234");
    const server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    servers.push(server);
    const url = `http://127.0.0.1:${String(server.port)}`;
    async function signIn(username: string, password: string): Promise<string> {
      const res = await fetch(`${url}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      return ProfileSessionSchema.parse(await res.json()).token;
    }
    const ownerToken = await signIn("owner", "owner-pass-1234");
    await fetch(`${url}/auth/profiles`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ username: "alice", password: "alice-temp-pass-1234" }),
    });
    const aliceTempToken = await signIn("alice", "alice-temp-pass-1234");
    const aliceChanged = await fetch(`${url}/auth/password`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${aliceTempToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ password: "alice-pass-1234" }),
    });
    const aliceToken = ProfileSessionSchema.parse(await aliceChanged.json()).token;
    return {
      url,
      wsUrl: `ws://127.0.0.1:${String(server.port)}/ws`,
      ownerToken,
      aliceToken,
    };
  }

  function connectAndWaitSnapshot(
    wsUrl: string,
    sessionToken: string,
  ): Promise<{
    ws: WebSocket;
    messages: ReturnType<typeof parseDaemonMessage>[];
  }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      sockets.push(ws);
      const messages: ReturnType<typeof parseDaemonMessage>[] = [];
      let settled = false;
      ws.on("open", () => {
        ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken }));
      });
      ws.on("message", (raw) => {
        const text = typeof raw === "string" ? raw : Buffer.from(raw as Buffer).toString("utf8");
        const msg = parseDaemonMessage(JSON.parse(text));
        messages.push(msg);
        if (!settled && msg.type === "snapshot") {
          settled = true;
          resolve({ ws, messages });
        }
      });
      ws.on("error", (err) => {
        if (!settled) reject(err);
      });
    });
  }

  it("stores theme settings and custom themes per Profile and isolates Profiles", async () => {
    const { url, ownerToken, aliceToken } = await setup();

    const unauth = await fetch(`${url}/auth/theme`);
    expect(unauth.status).toBe(401);

    const initial = ProfileThemeStateSchema.parse(
      await fetch(`${url}/auth/theme`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }).then((r) => r.json()),
    );
    expect(initial.settings.activeThemeId).toBe("alfred-light");
    expect(initial.customThemes).toEqual([]);

    const saved = ProfileThemeStateSchema.parse(
      await fetch(`${url}/auth/theme/custom`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: "vscode-dracula",
          name: "Dracula",
          variant: "dark",
          activate: true,
          json: {
            id: "vscode-dracula",
            name: "Dracula",
            variant: "dark",
            colors: { background: "#282a36", accent: "#bd93f9" },
          },
        }),
      }).then((r) => r.json()),
    );
    expect(saved.settings.activeThemeId).toBe("vscode-dracula");
    expect(saved.settings.useSystemTheme).toBe(false);
    expect(saved.customThemes).toHaveLength(1);
    expect(saved.customThemes[0]?.name).toBe("Dracula");

    // Alice's Profile stays untouched.
    const aliceInitial = ProfileThemeStateSchema.parse(
      await fetch(`${url}/auth/theme`, {
        headers: { authorization: `Bearer ${aliceToken}` },
      }).then((r) => r.json()),
    );
    expect(aliceInitial.settings.activeThemeId).toBe("alfred-light");
    expect(aliceInitial.customThemes).toEqual([]);

    // Deleting the active custom theme falls back to built-in alfred-light.
    const afterDelete = ProfileThemeStateSchema.parse(
      await fetch(`${url}/auth/theme/custom/vscode-dracula`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }).then((r) => r.json()),
    );
    expect(afterDelete.customThemes).toEqual([]);
    expect(afterDelete.settings.activeThemeId).toBe("alfred-light");
  });

  it("broadcasts theme_changed only to open devices of the same Profile", async () => {
    const { url, wsUrl, ownerToken, aliceToken } = await setup();
    const ownerDevice2 = await connectAndWaitSnapshot(wsUrl, ownerToken);
    const aliceDevice = await connectAndWaitSnapshot(wsUrl, aliceToken);

    await fetch(`${url}/auth/theme/settings`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        activeThemeId: "catppuccin-mocha",
        defaultDarkThemeId: "catppuccin-mocha",
        defaultLightThemeId: "alfred-light",
        useSystemTheme: false,
      }),
    });

    await vi.waitFor(() => {
      expect(ownerDevice2.messages.some((m) => m.type === "theme_changed")).toBe(true);
    });
    expect(aliceDevice.messages.some((m) => m.type === "theme_changed")).toBe(false);
  });
});
