import { createECDH, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  ConnectorsListSchema,
  DEFAULT_MAIN_THREAD_ID,
  PermissionsSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  OWNER_ID,
  createPiDurableAgentRuntime,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  startConnectorOutageNotifications,
  startDaemonServer,
  vapidKeySource,
  type ConnectorClock,
  type DaemonServer,
} from "../index.ts";
import { startFakeMcpServer } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-outage-owner-password";
const TOKEN = "example-archive-token-0123456789";
const MINUTE = 60_000;

/** A clock the test moves by hand: timers fire only when it is advanced past them. */
function manualClock(): ConnectorClock & { advance(ms: number): void } {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
      }
      now = target;
    },
  };
}

/** A stand-in for a push service that counts what it receives. */
async function startPushService() {
  const received: string[] = [];
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      received.push(req.url ?? "");
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${String(port)}/push/phone`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (value === undefined) throw new Error("condition not reached yet");
      return value;
    },
    { timeout: 5000, interval: 20 },
  );
}

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

describe("Connector outages", () => {
  const dirs: string[] = [];
  const closers: (() => Promise<void> | void)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0).reverse()) await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A daemon with one Connector, "Example archive", whose Agent makes `calls` search calls. */
  async function startDaemon(options: { calls?: number; secret?: string; down?: boolean } = {}) {
    const archive = await startFakeMcpServer({
      tools: [{ name: "search_documents", title: "Search documents" }, { name: "delete_document" }],
      token: TOKEN,
    });
    closers.push(() => archive.stop());
    const dir = mkdtempSync(join(tmpdir(), "alfred-outages-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"), { recursive: true });
    openFileSecretStore(join(dir, "secrets")).write("archive.token", options.secret ?? TOKEN);
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(
      configPath,
      [
        "connectors:",
        "  - id: archive",
        "    name: Example archive",
        `    url: ${archive.url}`,
        "    secret: archive.token",
        "",
      ].join("\n"),
    );
    if (options.down === true) await archive.stop();

    const results: string[] = [];
    const told: ((text: string) => void)[] = [];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const responses: FauxResponseStep[] = [];
    for (let index = 0; index < (options.calls ?? 0); index += 1) {
      const callId = `call-${String(index)}`;
      responses.push(
        fauxAssistantMessage(
          fauxToolCall("archive_search_documents", { query: "receipt" }, { id: callId }),
          { stopReason: "toolUse" },
        ),
        (context: AiContext) => {
          const text = toolResultText(context, callId);
          results.push(text);
          for (const resolve of told.splice(0)) resolve(text);
          return fauxAssistantMessage("Done.");
        },
      );
    }
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);

    const clock = manualClock();
    const catalog = createToolCatalog();
    const connectors = createRemoteConnectors({
      configPath,
      secrets: openFileSecretStore(join(dir, "secrets")),
      catalog,
      clock,
    });
    closers.push(() => connectors.close());
    await connectors.start();
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store, agent) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          approvals: { store: store.approvals, profileId },
        }),
      { toolCatalog: catalog, remoteConnectors: connectors },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const push = await startPushService();
    closers.push(() => push.close());
    const vapid = vapidKeySource(
      join(dir, "secrets", "vapid.json"),
      "mailto:owner@example.invalid",
    );
    const stopNotifications = startConnectorOutageNotifications({
      connectors,
      subscriptions: profiles.store.pushSubscriptions,
      ownerId: OWNER_ID,
      keys: vapid,
      clock,
    });
    closers.push(stopNotifications);
    server = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      profiles,
      pushPublicKey: () => vapid().publicKey,
      pushEndpoints: (endpoint) => endpoint.hostname === "127.0.0.1",
    });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;
    const session = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    );
    async function request(path: string, body?: unknown): Promise<unknown> {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return await response.json();
    }
    const device = {
      endpoint: push.url,
      keys: (() => {
        const ecdh = createECDH("prime256v1");
        return {
          p256dh: ecdh.generateKeys().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        };
      })(),
      appOrigin: "https://alfred-dev.example.ts.net",
    };
    await request("/auth/push/enable", device);

    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
    closers.push(() => {
      ws.close();
    });
    const inbox: DaemonMessage[] = [];
    ws.on("message", (data: Buffer) => {
      inbox.push(parseDaemonMessage(JSON.parse(data.toString("utf8"))));
    });
    await new Promise<void>((resolve) => {
      ws.once("open", () => {
        resolve();
      });
    });
    ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: session.token }));
    await until(() => inbox.find((message) => message.type === "snapshot"));
    let asked = 0;

    const listing = async () =>
      ConnectorsListSchema.parse(await request("/auth/connectors")).connectors.find(
        (connector) => connector.id === "archive",
      );
    const permission = async (tool: string) =>
      PermissionsSchema.parse(await request("/auth/permissions")).tools.find(
        (rules) => rules.tool === tool,
      );

    return {
      archive,
      clock,
      /** Lets anything in flight finish, to check that something did not happen. */
      async settle() {
        for (let round = 0; round < 10; round += 1) await listing();
      },
      push,
      listing,
      permission,
      /**
       * As a daemon restart finds the Connector: its server is down and nothing about its Tools
       * is known, while the rules stored for them stay.
       */
      async restartConnectors() {
        await connectors.close();
        catalog.setConnectorTools("Example archive", []);
        catalog.setConnectorUnavailable("Example archive", null);
        const fresh = createRemoteConnectors({
          configPath,
          secrets: openFileSecretStore(join(dir, "secrets")),
          catalog,
          clock,
        });
        closers.push(() => fresh.close());
        await fresh.start();
        return fresh.states()[0] ?? { status: "missing" };
      },
      /** Let the Agent search without asking, then resolve with what its call returned. */
      async classify() {
        await request("/auth/permissions/rules", {
          kind: "risk_level",
          tool: "archive_search_documents",
          risk: "read",
        });
      },
      /** Ask the Agent to search and resolve with what the Tool returned to it. */
      ask(): Promise<string> {
        const result = new Promise<string>((resolve) => {
          told.push(resolve);
        });
        asked += 1;
        ws.send(
          JSON.stringify(
            createSubmitMessage({
              threadId: DEFAULT_MAIN_THREAD_ID,
              requestId: `req-${String(asked)}`,
              text: "Find my receipt",
            }),
          ),
        );
        return result;
      },
      results,
    };
  }

  it("marks a Connector unavailable when its server stops, and answers a call in plain words", async () => {
    const daemon = await startDaemon({ calls: 1 });
    await daemon.classify();
    expect(await daemon.listing()).toMatchObject({ status: "connected", toolCount: 2 });
    expect(await daemon.permission("archive_search_documents")).toMatchObject({ available: true });

    await daemon.archive.stop();
    const text = await daemon.ask();

    expect(text).toContain("Example archive can't be reached right now.");
    expect(text).not.toContain("ECONNREFUSED");
    expect(text).not.toContain("fetch failed");
    expect(await daemon.listing()).toMatchObject({ status: "unreachable", toolCount: 2 });
    // The Tools stay in the catalog, so their rules stay visible, but they can't be used now.
    expect(await daemon.permission("archive_search_documents")).toMatchObject({
      available: false,
      unavailableReason: "Example archive can't be reached right now.",
      label: "Search documents",
      source: { kind: "connector", name: "Example archive" },
    });
  });

  it("shows a rejected token as Token rejected, in the call's answer too", async () => {
    const daemon = await startDaemon({ calls: 1 });
    await daemon.classify();
    daemon.archive.setToken("example-rotated-token-9876543210");

    const text = await daemon.ask();

    expect(text).toContain("Example archive isn't accepting Alfred's token.");
    expect(await daemon.listing()).toMatchObject({ status: "token_rejected" });
    expect(await daemon.permission("archive_search_documents")).toMatchObject({
      available: false,
      unavailableReason: "Example archive isn't accepting Alfred's token.",
    });
  });

  it("gives a runtime built during an outage the Connector's Tools once it is back", async () => {
    const daemon = await startDaemon({ calls: 1, down: true });
    expect(await daemon.listing()).toMatchObject({ status: "unreachable", toolCount: 0 });

    await daemon.archive.start();
    daemon.clock.advance(5_000);
    await until(async () => ((await daemon.listing())?.status === "connected" ? true : undefined));
    await daemon.classify();

    expect(await daemon.ask()).toContain('Ran search_documents with {"query":"receipt"}');
  });

  it("shows why the stored rules of a Connector that never answered since start are unavailable", async () => {
    const daemon = await startDaemon({ calls: 0 });
    await daemon.classify();
    await daemon.archive.stop();
    const restarted = await daemon.restartConnectors();

    expect(restarted.status).toBe("unreachable");
    expect(await daemon.permission("archive_search_documents")).toMatchObject({
      available: false,
      unavailableReason: "Example archive can't be reached right now.",
    });
  });

  it("starts with a rejected token as Token rejected", async () => {
    const daemon = await startDaemon({ secret: "example-wrong-token-000000000000" });
    expect(await daemon.listing()).toMatchObject({ status: "token_rejected", toolCount: 0 });
  });

  it("reconnects in the background with a growing wait, and the same Agent can call again", async () => {
    const daemon = await startDaemon({ calls: 2 });
    await daemon.classify();
    await daemon.archive.stop();
    expect(await daemon.ask()).toContain("can't be reached right now");
    expect(await daemon.listing()).toMatchObject({ status: "unreachable" });

    // The first retry comes after 5 seconds and fails, so the next waits 10.
    daemon.clock.advance(5_000);
    await daemon.settle();
    await daemon.archive.start();
    daemon.clock.advance(5_000);
    await daemon.settle();
    expect(await daemon.listing()).toMatchObject({ status: "unreachable" });

    daemon.clock.advance(5_000);
    await until(async () => ((await daemon.listing())?.status === "connected" ? true : undefined));
    expect(await daemon.permission("archive_search_documents")).toMatchObject({
      available: true,
    });

    const text = await daemon.ask();
    expect(text).toContain('Ran search_documents with {"query":"receipt"}');
  });

  it("notices a server that stops while nobody is calling it", async () => {
    const daemon = await startDaemon();
    await daemon.archive.stop();

    daemon.clock.advance(MINUTE);
    await until(async () =>
      (await daemon.listing())?.status === "unreachable" ? true : undefined,
    );
  });

  it("sends the Owner one push after 10 minutes down, and another only after a new outage", async () => {
    const daemon = await startDaemon({ down: true });
    expect(await daemon.listing()).toMatchObject({ status: "unreachable" });

    daemon.clock.advance(10 * MINUTE - 1_000);
    await daemon.settle();
    expect(daemon.push.received).toEqual([]);

    daemon.clock.advance(1_000);
    await until(() => (daemon.push.received.length === 1 ? true : undefined));

    // Still down for a long time: no repeats.
    for (let step = 0; step < 6; step += 1) {
      daemon.clock.advance(5 * MINUTE);
      await daemon.settle();
    }
    expect(daemon.push.received).toHaveLength(1);

    await daemon.archive.start();
    daemon.clock.advance(5 * MINUTE);
    await until(async () => ((await daemon.listing())?.status === "connected" ? true : undefined));
    daemon.clock.advance(20 * MINUTE);
    await daemon.settle();
    expect(daemon.push.received).toHaveLength(1);

    // A new outage is found by the periodic check, and 10 minutes later the Owner hears again.
    await daemon.archive.stop();
    daemon.clock.advance(MINUTE);
    await until(async () =>
      (await daemon.listing())?.status === "unreachable" ? true : undefined,
    );
    daemon.clock.advance(9 * MINUTE);
    await daemon.settle();
    expect(daemon.push.received).toHaveLength(1);
    daemon.clock.advance(MINUTE);
    await until(() => (daemon.push.received.length === 2 ? true : undefined));
  });

  it("sends no push for an outage that ends within 10 minutes", async () => {
    const daemon = await startDaemon({ down: true });
    await daemon.archive.start();
    daemon.clock.advance(5_000);
    await until(async () => ((await daemon.listing())?.status === "connected" ? true : undefined));

    daemon.clock.advance(30 * MINUTE);
    await daemon.settle();
    expect(daemon.push.received).toEqual([]);
  });
});
