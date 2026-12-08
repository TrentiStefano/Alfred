import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const manifestName = "release-manifest.json";
const signatureName = "release-manifest.sig";

function targets(version: string) {
  return [
    {
      kind: "desktop",
      platform: "windows",
      architecture: "x64",
      fileName: `Alfred-Setup-${version}-windows-x64.exe`,
    },
    {
      kind: "desktop",
      platform: "macos",
      architecture: "arm64",
      fileName: `Alfred-${version}-macos-arm64.dmg`,
    },
    {
      kind: "desktop",
      platform: "macos",
      architecture: "x64",
      fileName: `Alfred-${version}-macos-x64.dmg`,
    },
    {
      kind: "desktop",
      platform: "linux",
      architecture: "amd64",
      fileName: `Alfred-${version}-linux-amd64.deb`,
    },
    {
      kind: "host",
      platform: "windows",
      architecture: "x64",
      fileName: `Alfred-Host-${version}-windows-x64.exe`,
    },
  ];
}

async function makeManifest(version: string, directory: string): Promise<Buffer> {
  const installers = targets(version);
  const knownEntries = new Set([
    manifestName,
    signatureName,
    ...installers.map((target) => target.fileName),
  ]);
  for (const entry of await readdir(directory)) {
    if (!knownEntries.has(entry)) throw new Error(`Unexpected release artifact ${entry}`);
  }
  const artifacts = await Promise.all(
    installers.map(async (target) => {
      const path = join(directory, target.fileName);
      const file = await lstat(path);
      if (!file.isFile() || file.size === 0)
        throw new Error(`Invalid release artifact ${target.fileName}`);

      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path)) {
        if (!Buffer.isBuffer(chunk)) throw new Error(`Cannot read bytes from ${target.fileName}`);
        hash.update(chunk);
      }
      return { ...target, size: file.size, sha256: hash.digest("hex") };
    }),
  );

  return Buffer.from(JSON.stringify({ schemaVersion: 1, version, artifacts }, null, 2) + "\n");
}

function keyBytes(name: string): Buffer {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} to the base64-encoded Ed25519 DER key`);
  return Buffer.from(value, "base64");
}

async function main(): Promise<void> {
  const [command, version, directory] = process.argv.slice(2);
  if (
    (command !== "sign" && command !== "verify") ||
    version === undefined ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) ||
    directory === undefined
  ) {
    throw new Error(
      "Usage: node tools/release/manifest.ts sign|verify <stable-version> <artifact-directory>",
    );
  }

  const manifestPath = join(directory, manifestName);
  const signaturePath = join(directory, signatureName);
  if (command === "sign") {
    const key = createPrivateKey({
      key: keyBytes("ALFRED_RELEASE_PRIVATE_KEY"),
      format: "der",
      type: "pkcs8",
    });
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error("The release signing key must be Ed25519");
    const manifest = await makeManifest(version, directory);
    await writeFile(manifestPath, manifest, { flag: "wx" });
    await writeFile(signaturePath, sign(null, manifest, key).toString("base64") + "\n", {
      flag: "wx",
    });
    return;
  }

  const key = createPublicKey({
    key: keyBytes("ALFRED_RELEASE_PUBLIC_KEY"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error("The release verification key must be Ed25519");
  const manifest = await readFile(manifestPath);
  const signature = Buffer.from(await readFile(signaturePath, "utf8"), "base64");
  if (!verify(null, manifest, key, signature))
    throw new Error("Invalid release manifest signature");
  const expected = await makeManifest(version, directory);
  if (!manifest.equals(expected))
    throw new Error("Release artifacts do not match the signed manifest");
}

main().catch((error: unknown) => {
  process.stderr.write(
    (error instanceof Error ? error.message : "Release verification failed") + "\n",
  );
  process.exitCode = 1;
});
