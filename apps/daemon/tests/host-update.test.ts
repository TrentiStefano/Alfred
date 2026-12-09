import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  createHostReleaseChecker,
  createStubAgentRuntime,
  openProfiles,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

describe("Owner-only host update settings", () => {
  let server: DaemonServer | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  });

  it("keeps checks off by default and lets only the Owner configure and dismiss notices", async () => {
    directory = mkdtempSync(join(tmpdir(), "alfred-host-update-"));
    const store = openProfiles(join(directory, "profiles.sqlite"));
    await store.bootstrap("owner", "owner-password-1234");
    const owner = await store.signIn("owner", "owner-password-1234");
    expect(owner).toBeDefined();
    await store.create(owner?.token ?? "", "profile", "profile-password-1234");
    const temporaryProfile = await store.signIn("profile", "profile-password-1234");
    const profile = await store.changePassword(
      temporaryProfile?.token ?? "",
      "profile-password-new-1234",
    );
    const profiles = {
      store,
      runtimeFor: () => Promise.resolve(createStubAgentRuntime()),
      waitForIdle: async () => {},
      close: () => {
        store.close();
        return Promise.resolve();
      },
    };
    server = await startDaemonServer({ profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const getSettings = (token: string) =>
      fetch(`${origin}/auth/host-updates`, { headers: { authorization: `Bearer ${token}` } });

    const initial = await getSettings(owner?.token ?? "");
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      enabled: false,
      dismissedVersion: null,
      installedVersion: null,
      availableVersion: null,
      releaseNotes: null,
      showNotice: false,
    });

    const forbidden = await fetch(`${origin}/auth/host-updates`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${profile?.token ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(forbidden.status).toBe(403);

    const enabled = await fetch(`${origin}/auth/host-updates`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${owner?.token ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(await enabled.json()).toMatchObject({ enabled: true, dismissedVersion: null });

    const dismissed = await fetch(`${origin}/auth/host-updates/dismiss`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner?.token ?? ""}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: "1.2.3" }),
    });
    expect(await dismissed.json()).toMatchObject({ enabled: true, dismissedVersion: "1.2.3" });
  });

  it("only publishes an available host release after verifying the signed manifest", async () => {
    directory = mkdtempSync(join(tmpdir(), "alfred-host-release-"));
    const store = openProfiles(join(directory, "profiles.sqlite"));
    const keys = generateKeyPairSync("ed25519");
    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        version: "1.2.3",
        artifacts: [
          {
            kind: "host",
            platform: "windows",
            architecture: "x64",
            fileName: "Alfred-Host-1.2.3-windows-x64.exe",
            size: 12,
            sha256: "a".repeat(64),
          },
        ],
      }),
    );
    const signature = sign(null, manifest, keys.privateKey).toString("base64");
    const fetcher: typeof fetch = (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/releases/latest")) {
        return Promise.resolve(
          Response.json({
            tag_name: "v1.2.3",
            body: "Host update notes",
            assets: [
              {
                name: "release-manifest.json",
                browser_download_url: "https://github.com/x/y/manifest",
              },
              {
                name: "release-manifest.sig",
                browser_download_url: "https://github.com/x/y/signature",
              },
              {
                name: "Alfred-Host-1.2.3-windows-x64.exe",
                browser_download_url: "https://github.com/x/y/host.exe",
              },
            ],
          }),
        );
      }
      if (url.endsWith("/manifest")) return Promise.resolve(new Response(manifest));
      if (url.endsWith("/signature")) return Promise.resolve(new Response(signature));
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const checker = createHostReleaseChecker({
      store,
      publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      installedVersion: "1.0.0",
      fetcher,
    });

    await checker.check();
    expect(checker.settings()).toMatchObject({
      availableVersion: "1.2.3",
      releaseNotes: "Host update notes",
      showNotice: true,
    });
    store.close();
  });
});
