import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

    fail = false;
    await upgradeHost(request);
    expect(await readFile(join(root, "active-version"), "utf8")).toBe("2.0.0");
    expect(await readFile(join(state, "thread.db"), "utf8")).toBe("Migrated");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
