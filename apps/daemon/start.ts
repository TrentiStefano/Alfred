import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProfileCredentialsSchema } from "@alfred/protocol";
import {
  OWNER_ID,
  agentSqlitePath,
  createPiDurableAgentRuntime,
  createPodmanEnvironmentHost,
  createConnectorAdmin,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  installSignalShutdown,
  openProfileRuntimes,
  openProfiles,
  rotateVapidKeys,
  startApprovalNotifications,
  startConnectorOutageNotifications,
  startTriggerNotifications,
  startDaemonServer,
  vapidKeySource,
  voiceProvidersFromEnv,
  type AgentEnvironment,
  type RuntimeAgent,
} from "./index.ts";
import type { AttachmentStore } from "./lib/attachments.ts";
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
// The Owner's remote Connectors (ADR 0010) and the secrets they use, kept out of the repo.
const connectorsPath = resolve(
  process.env.ALFRED_CONNECTORS_PATH ?? join(dataDir, "connectors.yaml"),
);
const secretsDir = join(dataDir, "secrets");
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

/**
 * One Agent's runtime, with the Modules its definition names. Its Connectors run in its own
 * Environment, which the daemon opens only for an Agent with Connectors it installs.
 */
function createAgentRuntime(
  sqlitePath: string,
  profileId: string,
  store: ReturnType<typeof openProfiles>,
  agent: RuntimeAgent,
  environment: AgentEnvironment | undefined,
  attachments: AttachmentStore,
) {
  const { modules } = agent.definition;
  return createPiDurableAgentRuntime({
    sqlitePath,
    agent,
    ...(localAgentModel === undefined ? {} : { localModel: localAgentModel }),
    ...(modules.includes("shopping-list") ? { shoppingLists: { store, profileId } } : {}),
    triggerNotices: (threadId, title, text) =>
      store.triggers.recordNotice(profileId, threadId, title, text),
    approvals: {
      store: store.approvals,
      ...(modules.includes("demo-notes") ? { notes: store.demoNotes } : {}),
      profileId,
    },
    ...(environment === undefined ? {} : { environment }),
    attachments: { store: attachments, profileId },
    followUps: { store: store.followUps, profileId },
  });
}

/** One rootless Podman container per Agent with Connectors, from the pinned Environment image. */
function environmentHost() {
  return createPodmanEnvironmentHost({
    image: process.env.ALFRED_SEARXNG_IMAGE,
    ...(process.env.ALFRED_PODMAN_PATH !== undefined
      ? { podmanPath: process.env.ALFRED_PODMAN_PATH }
      : {}),
    ...(process.env.ALFRED_PODMAN_CONNECTION !== undefined
      ? { podmanConnection: process.env.ALFRED_PODMAN_CONNECTION }
      : {}),
    // A container that cannot start fails only its own Agent's Tool calls; the log says which.
    onError: (spec, error) => {
      process.stderr.write(
        `alfred-daemon could not start the Environment of Agent ${spec.agentId} of Profile ${spec.profileId}: ${error.message}\n`,
      );
    },
  });
}

async function serve() {
  // Reads every Profile's Subagent files now: an invalid one stops the daemon, naming the file.
  const enabledConnectors = searxngEnabled ? [SEARXNG_SEARCH_TOOL.source.name] : [];
  const toolCatalog = createToolCatalog(enabledConnectors);
  const secrets = openFileSecretStore(secretsDir);
  const remoteConnectors = createRemoteConnectors({
    configPath: connectorsPath,
    secrets,
    catalog: toolCatalog,
    // A valid edit of connectors.yaml applies without a restart.
    watch: {},
  });
  // A Connector that can't be reached now registers no Tools; the daemon still starts.
  await remoteConnectors.start();
  const profiles = openProfileRuntimes(dataDir, createAgentRuntime, {
    toolCatalog,
    remoteConnectors,
    // Webhook Triggers keep their tokens beside the Connector secrets.
    triggers: { secrets },
    connectorAdmin: createConnectorAdmin({
      configPath: connectorsPath,
      secrets,
      connectors: remoteConnectors,
    }),
    // The Permissions page shows a Connector's Tools as available only while it is installed.
    enabledConnectors,
    ...(searxngEnabled ? { environments: environmentHost() } : {}),
  });
  // The Owner's Agents resume interrupted work at once; other runtimes open on first use.
  for (const agent of profiles.agentsOf(OWNER_ID)) {
    if (existsSync(agentSqlitePath(dataDir, OWNER_ID, agent.id))) {
      await profiles.runtimeFor(OWNER_ID, agent.id);
    }
  }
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
  const stopTriggerNotifications = startTriggerNotifications({
    scheduler: profiles.triggers ?? {
      onRunEnded: () => () => undefined,
      onRunMissed: () => () => undefined,
    },
    store: profiles.store.triggers,
    subscriptions: profiles.store.pushSubscriptions,
    keys: vapidKeys,
    onError: (error) => {
      process.stderr.write(
        `alfred-daemon could not send a Trigger notification: ${error instanceof Error ? error.message : String(error)}
`,
      );
    },
  });
  const stopOutageNotifications = startConnectorOutageNotifications({
    connectors: remoteConnectors,
    subscriptions: profiles.store.pushSubscriptions,
    ownerId: OWNER_ID,
    keys: vapidKeys,
    onError: (error) => {
      process.stderr.write(
        `alfred-daemon could not send a Connector notification: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
  const recognitionUrl = process.env.ALFRED_SPEECH_RECOGNITION_URL?.trim();
  const synthesisUrl = process.env.ALFRED_SPEECH_SYNTHESIS_URL?.trim();
  const voice = !recognitionUrl
    ? undefined
    : { recognitionUrl, ...(synthesisUrl ? { synthesisUrl } : {}) };
  const voiceProviders = voiceProvidersFromEnv(process.env, voice);
  const server = await startDaemonServer({
    ...(voice === undefined ? {} : { voice }),
    ...(voiceProviders.configs.length === 0 ? {} : { voiceProviders }),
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
      stopOutageNotifications();
      stopTriggerNotifications();
      return server.close().finally(() => remoteConnectors.close());
    },
    onSignal: (signal) => process.stdout.write(`alfred-daemon shutting down on ${signal}\n`),
  });
  watchHostDrainControl({
    directory: resolve(process.env.ALFRED_HOST_CONTROL_DIR ?? join(dataDir, "host-control")),
    server,
    beforeClose: () => {
      stopNotifications();
      stopOutageNotifications();
      stopTriggerNotifications();
    },
    onError: (error) => {
      process.stderr.write(
        `alfred-daemon host update control error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    },
  });
}
