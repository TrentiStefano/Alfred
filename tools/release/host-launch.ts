import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface HostConfiguration {
  state: string;
  port: number;
  envFile?: string;
}

const root = process.cwd();
const config = JSON.parse(await readFile(join(root, "instance.json"), "utf8")) as HostConfiguration;
const version = (await readFile(join(root, "active-version"), "utf8")).trim();
if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
  throw new Error("Invalid installed host version");
}

const payload = join(root, "versions", version);
const entry = pathToFileURL(join(payload, "app", "start.js")).href;
const { releasePublicKey } = JSON.parse(await readFile(join(payload, "release.json"), "utf8")) as {
  releasePublicKey: string;
};
if (config.envFile) process.loadEnvFile(config.envFile);
Object.assign(process.env, {
  ALFRED_DATA_DIR: config.state,
  ALFRED_DAEMON_HOST: "127.0.0.1",
  ALFRED_DAEMON_PORT: String(config.port),
  ALFRED_WEB_ROOT: join(payload, "web"),
  ALFRED_HOST_CONTROL_DIR: join(root, "control"),
  ALFRED_RELEASE_VERSION: version,
  ALFRED_RELEASE_PUBLIC_KEY: releasePublicKey,
});
await import(entry);
