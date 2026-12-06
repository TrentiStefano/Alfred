import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileCredentialsSchema } from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  installSignalShutdown,
  openProfileRuntimes,
  openProfiles,
  startDaemonServer,
} from "./index.ts";
import { loadMainAgentDefinition } from "./lib/agent-config.ts";

const localEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env");
if (existsSync(localEnvPath)) {
  process.loadEnvFile(localEnvPath);
}
const host = process.env.ALFRED_DAEMON_HOST ?? "127.0.0.1";
const port = Number(process.env.ALFRED_DAEMON_PORT ?? "4040");
const defaultDataDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const dataDir = resolve(process.env.ALFRED_DATA_DIR ?? defaultDataDir);
const defaultWebRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "client",
  "build",
  "web",
);
const webRoot = resolve(process.env.ALFRED_WEB_ROOT ?? defaultWebRoot);

if (process.argv[2] === "setup-owner") {
  const profiles = openProfiles(join(dataDir, "profiles.sqlite"));
  try {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin as AsyncIterable<string>) {
      input += chunk;
      if (input.length > 4096) throw new Error("Setup input is too large.");
    }
    const { username, password } = ProfileCredentialsSchema.parse(JSON.parse(input));
    const created = await profiles.bootstrap(username, password);
    process.stdout.write(created ? "Owner Profile created.\n" : "Owner Profile already exists.\n");
  } catch {
    process.stderr.write(
      "Owner setup requires a username and a password of 12–256 characters in JSON on standard input.\n",
    );
    process.exitCode = 1;
  } finally {
    profiles.close();
  }
} else {
  await serve();
}

function createOwnerRuntime(sqlitePath: string, store: ReturnType<typeof openProfiles>) {
  return createPiDurableAgentRuntime({
    sqlitePath,
    shoppingLists: { store, profileId: "owner" },
    approvals: { store: store.approvals, notes: store.demoNotes, profileId: "owner" },
    searxng: {
      enabled: process.env.ALFRED_SEARXNG_ENABLED === "true",
      ...(process.env.ALFRED_SEARXNG_IMAGE !== undefined
        ? { image: process.env.ALFRED_SEARXNG_IMAGE }
        : {}),
      ...(process.env.ALFRED_SEARXNG_CONTAINER !== undefined
        ? { containerName: process.env.ALFRED_SEARXNG_CONTAINER }
        : {}),
      ...(process.env.ALFRED_PODMAN_PATH !== undefined
        ? { podmanPath: process.env.ALFRED_PODMAN_PATH }
        : {}),
      ...(process.env.ALFRED_PODMAN_CONNECTION !== undefined
        ? { podmanConnection: process.env.ALFRED_PODMAN_CONNECTION }
        : {}),
    },
  });
}

function createProfileRuntime(
  sqlitePath: string,
  profileId: string,
  store: ReturnType<typeof openProfiles>,
) {
  const { model } = loadMainAgentDefinition();
  return createPiDurableAgentRuntime({
    sqlitePath,
    shoppingLists: { store, profileId },
    approvals: { store: store.approvals, notes: store.demoNotes, profileId },
    agentDefinitionPath: fileURLToPath(new URL("./agents/profile.example.md", import.meta.url)),
    ...(model === undefined ? {} : { modelSpec: model }),
  });
}

async function serve() {
  const profiles = openProfileRuntimes(dataDir, (sqlitePath, owner, profileId, store) =>
    owner
      ? createOwnerRuntime(sqlitePath, store)
      : createProfileRuntime(sqlitePath, profileId, store),
  );
  if (existsSync(join(dataDir, "main.sqlite"))) await profiles.runtimeFor("owner");
  const serveWeb = existsSync(join(webRoot, "index.html"));
  const server = await startDaemonServer({
    host,
    port,
    profiles,
    ...(serveWeb ? { webRoot } : {}),
  });
  process.stdout.write(`alfred-daemon listening on http://${host}:${String(server.port)}\n`);
  process.stdout.write(
    serveWeb
      ? `alfred-daemon serving the web app from ${webRoot}\n`
      : "alfred-daemon is not serving the web app (run `flutter build web` in apps/client or set ALFRED_WEB_ROOT)\n",
  );
  installSignalShutdown({
    close: () => server.close(),
    onSignal: (signal) => process.stdout.write(`alfred-daemon shutting down on ${signal}\n`),
  });
}
