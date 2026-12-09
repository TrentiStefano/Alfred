import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileCredentialsSchema } from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  installSignalShutdown,
  openProfileRuntimes,
  openProfiles,
  rotateVapidKeys,
  startApprovalNotifications,
  startDaemonServer,
  vapidKeySource,
} from "./index.ts";
import { loadMainAgentDefinition } from "./lib/agent-config.ts";
import { SEARXNG_SEARCH_TOOL } from "./lib/tool-catalog.ts";
import { watchHostDrainControl } from "./lib/host-drain-control.ts";

const localEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env");
if (existsSync(localEnvPath)) {
  process.loadEnvFile(localEnvPath);
}
const localAgentModelId = process.env.ALFRED_LOCAL_AGENT_MODEL?.trim();
const localAgentModel = localAgentModelId
  ? {
      modelId: localAgentModelId,
      baseUrl: process.env.ALFRED_LOCAL_AGENT_URL ?? "http://127.0.0.1:9931/v1",
    }
  : undefined;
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
// Created on first start and kept as a secret in the data directory, never in `.env`.
const vapidKeyPath = join(dataDir, "secrets", "vapid.json");
const vapidSubject = process.env.ALFRED_VAPID_SUBJECT ?? "mailto:owner@example.invalid";
// Declared before the commands below run: `serve()` reads it while this module is still loading.
const searxngEnabled = process.env.ALFRED_SEARXNG_ENABLED === "true";

if (process.argv[2] === "rotate-push-keys") {
  const profiles = openProfiles(join(dataDir, "profiles.sqlite"));
  try {
    rotateVapidKeys(vapidKeyPath, vapidSubject);
    profiles.pushSubscriptions.clear();
    process.stdout.write(
      "Push keys rotated. A running daemon picks them up on its next notification. Each device turns notifications on again in Settings.\n",
    );
  } finally {
    profiles.close();
  }
} else if (process.argv[2] === "setup-owner") {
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
    ...(localAgentModel === undefined ? {} : { localModel: localAgentModel }),
    shoppingLists: { store, profileId: "owner" },
    approvals: { store: store.approvals, notes: store.demoNotes, profileId: "owner" },
    searxng: {
      enabled: searxngEnabled,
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
    ...(localAgentModel === undefined ? {} : { localModel: localAgentModel }),
    shoppingLists: { store, profileId },
    approvals: { store: store.approvals, notes: store.demoNotes, profileId },
    agentDefinitionPath: fileURLToPath(new URL("./agents/profile.example.md", import.meta.url)),
    ...(model === undefined ? {} : { modelSpec: model }),
  });
}

async function serve() {
  const profiles = openProfileRuntimes(
    dataDir,
    (sqlitePath, owner, profileId, store) =>
      owner
        ? createOwnerRuntime(sqlitePath, store)
        : createProfileRuntime(sqlitePath, profileId, store),
    // The Permissions page shows a Connector's Tools as available only while it is installed.
    { enabledConnectors: searxngEnabled ? [SEARXNG_SEARCH_TOOL.source.name] : [] },
  );
  if (existsSync(join(dataDir, "main.sqlite"))) await profiles.runtimeFor("owner");
  const serveWeb = existsSync(join(webRoot, "index.html"));
  const vapidKeys = vapidKeySource(vapidKeyPath, vapidSubject);
  const stopNotifications = startApprovalNotifications({
    approvals: profiles.store.approvals,
    subscriptions: profiles.store.pushSubscriptions,
    keys: vapidKeys,
    onError: (error) => {
      process.stderr.write(
        `alfred-daemon could not send a notification: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
  const recognitionUrl = process.env.ALFRED_SPEECH_RECOGNITION_URL?.trim();
  const synthesisUrl = process.env.ALFRED_SPEECH_SYNTHESIS_URL?.trim();
  const server = await startDaemonServer({
    ...(localAgentModel === undefined || !recognitionUrl
      ? {}
      : { voice: { recognitionUrl, ...(synthesisUrl ? { synthesisUrl } : {}) } }),
    host,
    port,
    ...(process.env.ALFRED_RELEASE_VERSION === undefined
      ? {}
      : { releaseVersion: process.env.ALFRED_RELEASE_VERSION }),
    ...(process.env.ALFRED_RELEASE_PUBLIC_KEY === undefined
      ? {}
      : { releasePublicKey: process.env.ALFRED_RELEASE_PUBLIC_KEY }),
    profiles,
    pushPublicKey: () => vapidKeys().publicKey,
    ...(serveWeb ? { webRoot } : {}),
  });
  process.stdout.write(`alfred-daemon listening on http://${host}:${String(server.port)}\n`);
  process.stdout.write(
    serveWeb
      ? `alfred-daemon serving the web app from ${webRoot}\n`
      : "alfred-daemon is not serving the web app (run `flutter build web` in apps/client or set ALFRED_WEB_ROOT)\n",
  );
  installSignalShutdown({
    close: () => {
      stopNotifications();
      return server.close();
    },
    onSignal: (signal) => process.stdout.write(`alfred-daemon shutting down on ${signal}\n`),
  });
  watchHostDrainControl({
    directory: resolve(process.env.ALFRED_HOST_CONTROL_DIR ?? join(dataDir, "host-control")),
    server,
    beforeClose: stopNotifications,
    onError: (error) => {
      process.stderr.write(
        `alfred-daemon host update control error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
}
