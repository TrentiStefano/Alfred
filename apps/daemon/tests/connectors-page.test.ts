import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
  ConnectorsListSchema,
  PermissionsSchema,
  ProfileSessionSchema,
  type ConnectorListing,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer, type FakeMcpTool } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-connectors-owner-password";
const TOKEN = "example-archive-token-0123456789";

const ARCHIVE_TOOLS: FakeMcpTool[] = [
  { name: "search_documents", title: "Search documents" },
  { name: "delete_document" },
];
const CALENDAR_TOOLS: FakeMcpTool[] = [{ name: "list_events" }];

const yamlOf = (entries: { id: string; name: string; url: string; secret?: string }[]) =>
  [
    "connectors:",
    ...entries.flatMap((entry) => [
      `  - id: ${entry.id}`,
      `    name: ${entry.name}`,
      `    url: ${entry.url}`,
      ...(entry.secret === undefined ? [] : [`    secret: ${entry.secret}`]),
    ]),
    "",
  ].join("\n");

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (value === undefined) throw new Error("condition not reached yet");
      return value;
    },
    { timeout: 5000, interval: 25 },
  );
}

describe("Settings → Connectors: listing and live reload", () => {
  const dirs: string[] = [];
  const fakes: FakeMcpServer[] = [];
  const closers: (() => Promise<void>)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function fakeServer(tools: FakeMcpTool[], token?: string) {
    const fake = await startFakeMcpServer({ tools, ...(token === undefined ? {} : { token }) });
    fakes.push(fake);
    return fake;
  }

  async function startDaemon(options: {
    yaml: (daemonDir: string) => string;
    secret?: string;
    searxng?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-connectors-page-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"), { recursive: true });
    const secrets = openFileSecretStore(join(dir, "secrets"));
    if (options.secret !== undefined) secrets.write("archive.token", options.secret);
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(configPath, options.yaml(dir));

    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    const enabledConnectors = options.searxng === true ? ["SearXNG"] : [];
    const catalog = createToolCatalog(enabledConnectors);
    const connectors = createRemoteConnectors({
      configPath,
      secrets,
      catalog,
      watch: { debounceMs: 20 },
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
      { toolCatalog: catalog, remoteConnectors: connectors, enabledConnectors },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const signIn = async (username: string, password: string) =>
      ProfileSessionSchema.parse(
        await (
          await fetch(`${origin}/auth/sign-in`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username, password }),
          })
        ).json(),
      );
    const owner = await signIn("owner", OWNER_PASSWORD);

    async function get(path: string, token: string | null = owner.token) {
      const response = await fetch(`${origin}${path}`, {
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      });
      return { status: response.status, text: await response.text() };
    }
    async function post(path: string, body: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return response.status;
    }
    async function list() {
      const { text } = await get("/auth/connectors");
      return ConnectorsListSchema.parse(JSON.parse(text));
    }
    async function listed(id: string): Promise<ConnectorListing | undefined> {
      return (await list()).connectors.find((connector) => connector.id === id);
    }
    async function permissionTools() {
      const { text } = await get("/auth/permissions");
      return PermissionsSchema.parse(JSON.parse(text)).tools.map((tool) => tool.tool);
    }

    return {
      configPath,
      get,
      post,
      list,
      listed,
      permissionTools,
      async member() {
        await profiles.store.create(owner.token, "example-member", "a-temporary-member-password");
        const temporary = await signIn("example-member", "a-temporary-member-password");
        const changed = ProfileSessionSchema.parse(
          await (
            await fetch(`${origin}/auth/password`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${temporary.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ password: "example-member-password" }),
            })
          ).json(),
        );
        return changed.token;
      },
    };
  }

  it("lists each Connector with its status and Tool counts, never its secret", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const daemon = await startDaemon({
      yaml: () =>
        yamlOf([
          { id: "archive", name: "Example archive", url: archive.url, secret: "archive.token" },
        ]),
      secret: TOKEN,
      searxng: true,
    });

    const page = await daemon.get("/auth/connectors");
    expect(page.status).toBe(200);
    expect(page.text).not.toContain(TOKEN);
    const { connectors, configError } = ConnectorsListSchema.parse(JSON.parse(page.text));
    expect(configError).toBeNull();
    expect(connectors.map((connector) => connector.id)).toEqual(["searxng", "archive"]);
    expect(connectors[0]).toMatchObject({ name: "SearXNG", builtIn: true, status: "connected" });
    expect(connectors[1]).toMatchObject({
      name: "Example archive",
      builtIn: false,
      url: archive.url,
      status: "connected",
      toolCount: 2,
      unclassifiedCount: 2,
      hasSecret: true,
    });

    await daemon.post("/auth/permissions/rules", {
      kind: "risk_level",
      tool: "archive_search_documents",
      risk: "read",
    });
    expect(await daemon.listed("archive")).toMatchObject({ toolCount: 2, unclassifiedCount: 1 });
  });

  it("refuses a Profile that is not the Owner, and a caller who is not signed in", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon({
      yaml: () => yamlOf([{ id: "archive", name: "Example archive", url: archive.url }]),
    });
    const member = await daemon.member();

    expect((await daemon.get("/auth/connectors", member)).status).toBe(403);
    expect((await daemon.get("/auth/connectors", null)).status).toBe(401);
  });

  it("shows a rejected token, and a server that does not answer, as different statuses", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const calendar = await fakeServer(CALENDAR_TOOLS);
    await calendar.stop();
    const daemon = await startDaemon({
      yaml: () =>
        yamlOf([
          { id: "archive", name: "Example archive", url: archive.url, secret: "archive.token" },
          { id: "calendar", name: "Example calendar", url: calendar.url },
        ]),
      secret: "a-wrong-token",
    });

    expect(await daemon.listed("archive")).toMatchObject({
      status: "token_rejected",
      toolCount: 0,
    });
    expect(await daemon.listed("calendar")).toMatchObject({ status: "unreachable", toolCount: 0 });
  });

  it("applies an edited connectors.yaml without a restart: added, changed and removed", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const calendar = await fakeServer(CALENDAR_TOOLS);
    const daemon = await startDaemon({
      yaml: () => yamlOf([{ id: "archive", name: "Example archive", url: archive.url }]),
    });
    expect(await daemon.permissionTools()).toContain("archive_search_documents");
    expect(await daemon.permissionTools()).not.toContain("calendar_list_events");

    writeFileSync(
      daemon.configPath,
      yamlOf([
        { id: "archive", name: "Renamed archive", url: archive.url },
        { id: "calendar", name: "Example calendar", url: calendar.url },
      ]),
    );
    const added = await until(async () => await daemon.listed("calendar"));
    expect(added).toMatchObject({ status: "connected", toolCount: 1 });
    expect(await daemon.listed("archive")).toMatchObject({ name: "Renamed archive", toolCount: 2 });
    const { text } = await daemon.get("/auth/permissions");
    const tools = PermissionsSchema.parse(JSON.parse(text)).tools;
    expect(tools.find((tool) => tool.tool === "calendar_list_events")?.source?.name).toBe(
      "Example calendar",
    );
    expect(tools.find((tool) => tool.tool === "archive_delete_document")?.source?.name).toBe(
      "Renamed archive",
    );

    writeFileSync(
      daemon.configPath,
      yamlOf([{ id: "calendar", name: "Example calendar", url: calendar.url }]),
    );
    await until(async () => ((await daemon.listed("archive")) === undefined ? true : undefined));
    const remaining = await daemon.permissionTools();
    expect(remaining).not.toContain("archive_search_documents");
    expect(remaining).toContain("calendar_list_events");
  });

  it("keeps the last valid Connectors running and reports an invalid file until it is fixed", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon({
      yaml: () => yamlOf([{ id: "archive", name: "Example archive", url: archive.url }]),
    });

    writeFileSync(daemon.configPath, "connectors:\n  - id: Not A Valid Id\n    name: x\n");
    const broken = await until(async () => {
      const page = await daemon.list();
      return page.configError === null ? undefined : page;
    });
    expect(broken.configError).toContain("id");
    expect(broken.connectors.find((connector) => connector.id === "archive")).toMatchObject({
      status: "connected",
      toolCount: 2,
    });
    expect(await daemon.permissionTools()).toContain("archive_search_documents");

    writeFileSync(
      daemon.configPath,
      yamlOf([{ id: "archive", name: "Example archive", url: archive.url }]),
    );
    await until(async () => ((await daemon.list()).configError === null ? true : undefined));
  });
});
