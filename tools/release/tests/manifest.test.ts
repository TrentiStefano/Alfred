import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("a signed Alfred release detects changed metadata, installers, and missing targets", () => {
  const directory = mkdtempSync(join(tmpdir(), "alfred-release-"));
  const keys = generateKeyPairSync("ed25519");
  const environment = {
    ...process.env,
    ALFRED_RELEASE_PRIVATE_KEY: keys.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64"),
    ALFRED_RELEASE_PUBLIC_KEY: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const names = [
    "Alfred-Setup-1.2.3-windows-x64.exe",
    "Alfred-1.2.3-macos-arm64.dmg",
    "Alfred-1.2.3-macos-x64.dmg",
    "Alfred-1.2.3-linux-amd64.deb",
    "Alfred-Host-1.2.3-windows-x64.exe",
  ];
  try {
    for (const name of names) writeFileSync(join(directory, name), "abc");
    for (const command of ["sign", "verify"]) {
      execFileSync(process.execPath, ["tools/release/manifest.ts", command, "1.2.3", directory], {
        env: environment,
      });
    }
    const manifest: unknown = JSON.parse(
      readFileSync(join(directory, "release-manifest.json"), "utf8"),
    );
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      version: "1.2.3",
    });
    expect(manifest).toHaveProperty(
      "artifacts",
      expect.arrayContaining([
        {
          kind: "host",
          platform: "windows",
          architecture: "x64",
          fileName: "Alfred-Host-1.2.3-windows-x64.exe",
          size: 3,
          sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        },
      ]),
    );

    const check = (command: string) =>
      spawnSync(process.execPath, ["tools/release/manifest.ts", command, "1.2.3", directory], {
        env: environment,
        encoding: "utf8",
      });
    const manifestFile = join(directory, "release-manifest.json");
    const signedBytes = readFileSync(manifestFile);
    expect(check("sign").status).toBe(1);
    expect(readFileSync(manifestFile)).toEqual(signedBytes);
    writeFileSync(manifestFile, Buffer.concat([signedBytes, Buffer.from(" ")]));
    expect(check("verify")).toMatchObject({
      status: 1,
      stderr: "Invalid release manifest signature\n",
    });

    writeFileSync(manifestFile, signedBytes);
    writeFileSync(join(directory, "Alfred-Host-1.2.3-windows-x64.exe"), "abd");
    expect(check("verify")).toMatchObject({
      status: 1,
      stderr: "Release artifacts do not match the signed manifest\n",
    });

    writeFileSync(join(directory, "Alfred-Host-1.2.3-windows-arm64.exe"), "abc");
    const duplicated = check("verify");
    expect(duplicated.status).toBe(1);
    expect(duplicated.stderr).toContain("Unexpected release artifact");
    unlinkSync(join(directory, "Alfred-Host-1.2.3-windows-arm64.exe"));

    unlinkSync(join(directory, "Alfred-1.2.3-macos-x64.dmg"));
    const incomplete = check("sign");
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain("Alfred-1.2.3-macos-x64.dmg");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
