import { createPublicKey, verify } from "node:crypto";
import type { ProfileStore } from "./profiles.ts";

const RELEASES_API = "https://api.github.com/repos/TrentiStefano/Alfred/releases/latest";
const HOST_FILE = /^Alfred-Host-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-windows-x64\.exe$/;

interface HostRelease {
  version: string;
  notes: string;
  checkedAt: string;
}

/** Checks signed stable release metadata; installer bytes are verified by the local updater. */
export function createHostReleaseChecker(options: {
  store: ProfileStore;
  publicKey: string | undefined;
  installedVersion: string | undefined;
  fetcher?: typeof fetch;
}) {
  const fetcher = options.fetcher ?? fetch;
  let running: Promise<HostRelease | undefined> | undefined;

  async function check(): Promise<HostRelease | undefined> {
    if (running !== undefined) return running;
    running = performCheck().finally(() => {
      running = undefined;
    });
    return running;
  }

  async function performCheck(): Promise<HostRelease | undefined> {
    const checkedAt = new Date().toISOString();
    try {
      if (options.publicKey === undefined || options.publicKey.length === 0) {
        throw new Error("Host release verification key is not configured.");
      }
      const releaseResponse = await fetcher(RELEASES_API, {
        headers: { accept: "application/vnd.github+json", "user-agent": "Alfred-host-updates" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!releaseResponse.ok)
        throw new Error(`Release lookup failed (${String(releaseResponse.status)}).`);
      const release = (await releaseResponse.json()) as {
        tag_name?: unknown;
        body?: unknown;
        assets?: { name?: unknown; browser_download_url?: unknown }[];
      };
      const version =
        typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
      if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
        throw new Error("Latest release tag is not a stable version.");
      }
      const asset = (name: string): string => {
        const found = release.assets?.find((item) => item.name === name);
        if (typeof found?.browser_download_url !== "string")
          throw new Error(`Release is missing ${name}.`);
        const url = new URL(found.browser_download_url);
        if (url.hostname !== "github.com" && url.hostname !== "objects.githubusercontent.com") {
          throw new Error("Release asset host is not trusted.");
        }
        return url.toString();
      };
      const [manifestResponse, signatureResponse] = await Promise.all([
        fetcher(asset("release-manifest.json"), { signal: AbortSignal.timeout(10_000) }),
        fetcher(asset("release-manifest.sig"), { signal: AbortSignal.timeout(10_000) }),
      ]);
      if (!manifestResponse.ok || !signatureResponse.ok)
        throw new Error("Signed release metadata is unavailable.");
      const manifestBytes = Buffer.from(await manifestResponse.arrayBuffer());
      const signatureText = (await signatureResponse.text()).trim();
      if (manifestBytes.length > 1024 * 1024 || signatureText.length > 1024) {
        throw new Error("Signed release metadata exceeds its size limit.");
      }
      const key = createPublicKey({
        key: Buffer.from(options.publicKey, "base64"),
        format: "der",
        type: "spki",
      });
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, manifestBytes, key, Buffer.from(signatureText, "base64"))
      ) {
        throw new Error("Release manifest signature is invalid.");
      }
      const manifest: unknown = JSON.parse(manifestBytes.toString("utf8"));
      if (typeof manifest !== "object" || manifest === null)
        throw new Error("Release manifest is invalid.");
      const value = manifest as { schemaVersion?: unknown; version?: unknown; artifacts?: unknown };
      if (
        value.schemaVersion !== 1 ||
        value.version !== version ||
        !Array.isArray(value.artifacts)
      ) {
        throw new Error("Release manifest version does not match its tag.");
      }
      const targets = value.artifacts.filter((item) => {
        if (typeof item !== "object" || item === null) return false;
        const artifact = item as Record<string, unknown>;
        return (
          artifact.kind === "host" &&
          artifact.platform === "windows" &&
          artifact.architecture === "x64"
        );
      });
      if (targets.length !== 1)
        throw new Error("Release manifest must contain exactly one Windows host package.");
      const target = targets[0] as Record<string, unknown>;
      if (
        typeof target.fileName !== "string" ||
        !HOST_FILE.test(target.fileName) ||
        target.fileName !== `Alfred-Host-${version}-windows-x64.exe` ||
        typeof target.size !== "number" ||
        target.size <= 0 ||
        typeof target.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(target.sha256)
      ) {
        throw new Error("Release manifest host package metadata is invalid.");
      }
      asset(target.fileName);
      const releaseInfo: HostRelease = {
        version,
        notes: typeof release.body === "string" ? release.body.slice(0, 20_000) : "",
        checkedAt,
      };
      options.store.saveHostReleaseCheck(releaseInfo);
      return releaseInfo;
    } catch (error) {
      options.store.saveHostReleaseCheck({
        version: null,
        notes: null,
        checkedAt,
        error: error instanceof Error ? error.message : "Host release check failed.",
      });
      return undefined;
    }
  }

  function settings() {
    const preference = options.store.hostUpdateSettings();
    const lastCheck = preference.lastCheck;
    const availableVersion = lastCheck?.version ?? null;
    const isNewer =
      availableVersion !== null &&
      options.installedVersion !== undefined &&
      compareVersions(availableVersion, options.installedVersion) > 0;
    return {
      ...preference,
      installedVersion: options.installedVersion ?? null,
      availableVersion,
      releaseNotes: lastCheck?.notes ?? null,
      checkedAt: lastCheck?.checkedAt ?? null,
      checkError: lastCheck?.error ?? null,
      showNotice:
        availableVersion !== null && isNewer && preference.dismissedVersion !== availableVersion,
    };
  }

  return { check, settings };
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
