import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import {
  cp,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";

export interface HostService {
  stage(installer: string, directory: string): Promise<void>;
  drain(): Promise<void>;
  start(version: string): Promise<void>;
  stop(): Promise<void>;
}

interface Upgrade {
  root: string;
  state: string;
  installer: string;
  manifest: Buffer;
  signature: Buffer;
  service: HostService;
}

export const releaseVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function map(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid release metadata");
  }
  return value as Record<string, unknown>;
}

export async function readHostRelease(path: string) {
  const identity = map(JSON.parse(await readFile(join(path, "release.json"), "utf8")) as unknown);
  const { version, releasePublicKey } = identity;
  if (
    identity.schemaVersion !== 1 ||
    typeof version !== "string" ||
    !releaseVersionPattern.test(version) ||
    typeof releasePublicKey !== "string"
  ) {
    throw new Error("Invalid host release identity");
  }
  const key = createPublicKey({
    format: "der",
    type: "spki",
    key: Buffer.from(releasePublicKey, "base64"),
  });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid host release key");
  return { version, releasePublicKey, key };
}

export async function checkHostPayload(path: string) {
  const release = await readHostRelease(path);
  for (const file of ["alfred-daemon.cmd", "app/start.js", "web/index.html", "node/node.exe"]) {
    if (!(await lstat(join(path, file))).isFile())
      throw new Error(`Invalid host payload file ${file}`);
  }
  return release;
}

export async function independentHostPaths(root: string, state: string) {
  const install = await realpath(root);
  const data = await realpath(state);
  for (const [parent, child] of [
    [install, data],
    [data, install],
  ] as const) {
    const from = relative(parent, child);
    if (!isAbsolute(from) && from !== ".." && !from.startsWith(`..${sep}`)) {
      throw new Error("Host program files and state must be in separate directories");
    }
  }
  return { root: install, state: data };
}

export async function activateHost(root: string, version: string) {
  const temp = join(root, `version-${randomUUID()}.tmp`);
  await writeFile(temp, version, { flag: "wx" });
  await rename(temp, join(root, "active-version"));
}

async function verifiedInstaller(
  request: Upgrade,
  old: Awaited<ReturnType<typeof readHostRelease>>,
  staging: string,
) {
  if (
    request.signature.length !== 64 ||
    !verify(null, request.manifest, old.key, request.signature)
  ) {
    throw new Error("Invalid host release signature");
  }
  const manifest = map(JSON.parse(request.manifest.toString("utf8")) as unknown);
  const { version } = manifest;
  if (
    manifest.schemaVersion !== 1 ||
    typeof version !== "string" ||
    !releaseVersionPattern.test(version) ||
    !Array.isArray(manifest.artifacts)
  )
    throw new Error("Invalid host release manifest");
  const oldParts = old.version.split(".").map(BigInt);
  const newParts = version.split(".").map(BigInt);
  const changedAt = newParts.findIndex((part, index) => part !== oldParts[index]);
  if (changedAt === -1 || (newParts[changedAt] ?? 0n) <= (oldParts[changedAt] ?? 0n)) {
    throw new Error("Choose a newer host release");
  }
  const artifacts: unknown[] = manifest.artifacts;
  const hosts = artifacts.map(map).filter((entry) => entry.kind === "host");
  const [host] = hosts;
  const name = `Alfred-Host-${version}-windows-x64.exe`;
  if (
    hosts.length !== 1 ||
    !host ||
    host.platform !== "windows" ||
    host.architecture !== "x64" ||
    host.fileName !== name ||
    basename(request.installer) !== name ||
    typeof host.size !== "number" ||
    !Number.isSafeInteger(host.size) ||
    host.size <= 0 ||
    typeof host.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(host.sha256)
  ) {
    throw new Error("Release does not identify this Windows host installer");
  }
  const installer = join(staging, name);
  await copyFile(request.installer, installer, constants.COPYFILE_EXCL);
  const checksum = createHash("sha256");
  let length = 0;
  for await (const chunk of createReadStream(installer)) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Cannot read the host installer");
    length += chunk.length;
    checksum.update(chunk);
  }
  if (length !== host.size || checksum.digest("hex") !== host.sha256) {
    throw new Error("Host installer does not match the signed release");
  }
  return { installer, version };
}

export async function upgradeHost(request: Upgrade): Promise<string> {
  const { root, state } = await independentHostPaths(request.root, request.state);
  const lock = join(root, "update-lock");
  await mkdir(lock);
  try {
    const active = (await readFile(join(root, "active-version"), "utf8")).trim();
    if (!releaseVersionPattern.test(active)) throw new Error("Invalid installed host version");
    const old = await readHostRelease(join(root, "versions", active));
    if (old.version !== active)
      throw new Error("Installed host version does not match its release");
    const staging = await mkdtemp(join(root, "update-"));
    try {
      const { installer, version } = await verifiedInstaller(request, old, staging);
      const extraction = join(staging, "package");
      await mkdir(extraction);
      await request.service.stage(installer, extraction);
      const payload = join(extraction, "host");
      const next = await checkHostPayload(payload);
      if (next.version !== version || next.releasePublicKey !== old.releasePublicKey) {
        throw new Error("Staged host identity does not match the trusted release");
      }

      const versionDir = join(root, "versions", version);
      await rename(payload, versionDir);
      let drained = false;
      let activated = false;
      let backup: string | undefined;
      try {
        await request.service.drain();
        drained = true;
        await mkdir(join(root, "backups"), { recursive: true });
        backup = await mkdtemp(join(root, "backups", `${active}-`));
        await cp(state, join(backup, "state"), { recursive: true, verbatimSymlinks: true });
        await activateHost(root, version);
        activated = true;
        await request.service.start(version);
        return backup;
      } catch (error) {
        try {
          if (activated) {
            await request.service.stop();
            if (backup === undefined)
              throw new Error("The pre-upgrade backup is unavailable", { cause: error });
            await rename(state, `${state}.failed-${randomUUID()}`);
            await cp(join(backup, "state"), state, { recursive: true, verbatimSymlinks: true });
            await activateHost(root, active);
          }
          if (drained) await request.service.start(active);
          await rename(versionDir, join(staging, "failed"));
        } catch (recovery) {
          throw new AggregateError(
            [error, recovery],
            `Host recovery failed. Backup: ${backup ?? "unavailable"}`,
            { cause: recovery },
          );
        }
        throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    await rmdir(lock);
  }
}
