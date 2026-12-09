import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { upgradeHost, type HostService } from "../host-upgrade.ts";

test("the host drains before backup and restores old code and data if startup fails", async () => {
  const temp = await mkdtemp(join(tmpdir(), "alfred-host-upgrade-"));
  try {
    const root = join(temp, "install");
    const state = join(temp, "state");
    const oldHost = join(root, "versions", "1.0.0");
    await mkdir(oldHost, { recursive: true });
    await mkdir(state);
    await writeFile(join(root, "active-version"), "1.0.0");
    const key = generateKeyPairSync("ed25519");
    const releasePublicKey = key.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64");
    await writeFile(
      join(oldHost, "release.json"),
      JSON.stringify({ schemaVersion: 1, version: "1.0.0", releasePublicKey }),
    );
    await writeFile(join(state, "thread.db"), "Work in progress");
    const fileName = "Alfred-Host-2.0.0-windows-x64.exe";
    const file = join(temp, fileName);
    const bytes = Buffer.from("signed installer fixture");
    await writeFile(file, bytes);
    const manifest = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        version: "2.0.0",
        artifacts: [
          {
            kind: "host",
            platform: "windows",
            architecture: "x64",
            fileName,
            size: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      }),
    );
    const signature = sign(null, manifest, key.privateKey);
    const events: string[] = [];
    let fail = true;
    const service: HostService = {
      async stage(_installer, staging) {
        const payload = join(staging, "host");
        await mkdir(join(payload, "web"), { recursive: true });
        await mkdir(join(payload, "node"));
        await mkdir(join(payload, "app"));
        for (const name of [
          "web/index.html",
          "node/node.exe",
          "app/start.js",
          "alfred-daemon.cmd",
        ]) {
          await writeFile(join(payload, name), "fixture");
        }
        await writeFile(
          join(payload, "release.json"),
          JSON.stringify({ schemaVersion: 1, version: "2.0.0", releasePublicKey }),
        );
      },
      async drain() {
        events.push("drain");
        await writeFile(join(state, "thread.db"), "Work finished");
      },
      async start(version) {
        events.push(`start ${version}`);
        if (version === "2.0.0") {
          await writeFile(join(state, "thread.db"), "Migrated");
          if (fail) throw new Error("Unhealthy release");
        }
      },
      stop() {
        events.push("stop");
        return Promise.resolve();
      },
    };
    const request = { root, state, installer: file, manifest, signature, service };
    await writeFile(file, "tampered installer");
    await expect(upgradeHost(request)).rejects.toThrow("Host installer does not match");
    expect(events).toEqual([]);
    await writeFile(file, bytes);
    await expect(upgradeHost(request)).rejects.toThrow("Unhealthy release");
    expect(events).toEqual(["drain", "start 2.0.0", "stop", "start 1.0.0"]);
    expect(await readFile(join(root, "active-version"), "utf8")).toBe("1.0.0");
    expect(await readFile(join(state, "thread.db"), "utf8")).toBe("Work finished");
    expect(await readdir(join(root, "versions"))).toEqual(["1.0.0"]);

    fail = false;
    await upgradeHost(request);
    expect(await readFile(join(root, "active-version"), "utf8")).toBe("2.0.0");
    expect(await readFile(join(state, "thread.db"), "utf8")).toBe("Migrated");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("the host refuses an unsigned, older, or non-host release before touching the installation", async () => {
  const temp = await mkdtemp(join(tmpdir(), "alfred-host-refuse-"));
  try {
    const root = join(temp, "install");
    const state = join(temp, "state");
    const oldHost = join(root, "versions", "1.5.0");
    await mkdir(oldHost, { recursive: true });
    await mkdir(state);
    await writeFile(join(root, "active-version"), "1.5.0");
    const key = generateKeyPairSync("ed25519");
    const releasePublicKey = key.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64");
    const identity = JSON.stringify({ schemaVersion: 1, version: "1.5.0", releasePublicKey });
    await writeFile(join(oldHost, "release.json"), identity);
    await writeFile(join(state, "thread.db"), "Existing state");
    const events: string[] = [];
    const service: HostService = {
      stage: () => Promise.reject(new Error("must not stage")),
      drain: () => {
        events.push("drain");
        return Promise.resolve();
      },
      start: (version) => {
        events.push(`start ${version}`);
        return Promise.resolve();
      },
      stop: () => {
        events.push("stop");
        return Promise.resolve();
      },
    };
    const bytes = Buffer.from("installer fixture");
    const release = async (
      version: string,
      artifact: Record<string, unknown>,
      signer = key.privateKey,
    ) => {
      const fileName = `Alfred-Host-${version}-windows-x64.exe`;
      const installer = join(temp, fileName);
      await writeFile(installer, bytes);
      const manifest = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          version,
          artifacts: [
            {
              kind: "host",
              platform: "windows",
              architecture: "x64",
              fileName,
              size: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              ...artifact,
            },
          ],
        }),
      );
      return upgradeHost({
        root,
        state,
        installer,
        manifest,
        signature: sign(null, manifest, signer),
        service,
      });
    };

    await expect(release("2.0.0", {}, generateKeyPairSync("ed25519").privateKey)).rejects.toThrow(
      "Invalid host release signature",
    );
    await expect(release("1.4.9", {})).rejects.toThrow("Choose a newer host release");
    await expect(release("1.5.0", {})).rejects.toThrow("Choose a newer host release");
    await expect(release("2.0.0", { kind: "desktop" })).rejects.toThrow(
      "Release does not identify this Windows host installer",
    );
    await expect(release("2.0.0", { architecture: "arm64" })).rejects.toThrow(
      "Release does not identify this Windows host installer",
    );

    expect(events).toEqual([]);
    expect(await readFile(join(root, "active-version"), "utf8")).toBe("1.5.0");
    expect(await readFile(join(oldHost, "release.json"), "utf8")).toBe(identity);
    expect(await readFile(join(state, "thread.db"), "utf8")).toBe("Existing state");
    expect((await readdir(join(root, "versions"))).sort()).toEqual(["1.5.0"]);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
