import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { parse as parseYaml } from "yaml";
import {
  ConnectorTestResultSchema,
  ConnectorsListSchema,
  PermissionsSchema,
  ProfileSessionSchema,
  type ConnectorListing,
  type ConnectorTestResult,
} from "@alfred/protocol";
import {
  createConnectorAdmin,
  createPiDurableAgentRuntime,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer, type FakeMcpTool } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-admin-owner-password";
const TOKEN = "example-archive-token-0123456789";
const NEW_TOKEN = "example-archive-token-replacement";

const ARCHIVE_TOOLS: FakeMcpTool[] = [
  { name: "search_documents", title: "Search documents" },
  { name: "delete_document" },
];
const CALENDAR_TOOLS: FakeMcpTool[] = [{ name: "list_events" }];
const CLERK = [
  "---",
  "name: Clerk",
  "description: Files things.",
  "model: example/model",
  "connectors: [archive]",
  "---",
  "",
  "You are Clerk.",
  "",
].join("\n");

describe("Settings → Connectors: add, edit, remove and test", () => {
  const dirs: string[] = [];
  const fakes: FakeMcpServer[] = [];
  const httpServers: Server[] = [];
  const closers: (() => Promise<void>)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const http of httpServers.splice(0)) {
      http.closeAllConnections();
      await new Promise<void>((resolve) =>
        http.close(() => {
          resolve();
        }),
      );
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function fakeServer(tools: FakeMcpTool[], token?: string) {
    const fake = await startFakeMcpServer({ tools, ...(token === undefined ? {} : { token }) });
    fakes.push(fake);
    return fake;
  }

  /** A web server that answers every request with a page, and is no MCP server. */
  async function plainWebServer(): Promise<string> {
    const http = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><body>Hello</body></html>");
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    httpServers.push(http);
    const address = http.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    return `http://127.0.0.1:${String(port)}/mcp`;
  }

  async function startDaemon(initialYaml?: string, subagents: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-connector-admin-"));
    dirs.push(dir);
    const secretsDir = join(dir, "secrets");
    mkdirSync(secretsDir, { recursive: true });
    const secrets = openFileSecretStore(secretsDir);
    const configPath = join(dir, "connectors.yaml");
    if (initialYaml !== undefined) writeFileSync(configPath, initialYaml);
    mkdirSync(join(dir, "agents"), { recursive: true });
    for (const [id, text] of Object.entries(subagents)) {
      writeFileSync(join(dir, "agents", `${id}.md`), text);
    }

    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    const catalog = createToolCatalog([]);
    const connectors = createRemoteConnectors({
      configPath,
      secrets,
      catalog,
      watch: { debounceMs: 20 },
    });
    closers.push(() => connectors.close());
    await connectors.start();
    const connectorAdmin = createConnectorAdmin({ configPath, secrets, connectors });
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
      { toolCatalog: catalog, remoteConnectors: connectors, connectorAdmin },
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

    async function call(
      method: string,
      path: string,
      body?: unknown,
      token: string | null = owner.token,
    ) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    }
    async function listed(id: string): Promise<ConnectorListing | undefined> {
      const { text } = await call("GET", "/auth/connectors");
      return ConnectorsListSchema.parse(JSON.parse(text)).connectors.find(
        (connector) => connector.id === id,
      );
    }
    async function permissions() {
      const { text } = await call("GET", "/auth/permissions");
      return PermissionsSchema.parse(JSON.parse(text)).tools;
    }
    async function test(body: unknown): Promise<ConnectorTestResult> {
      const { status, text } = await call("POST", "/auth/connectors/test", body);
      expect(status).toBe(200);
      return ConnectorTestResultSchema.parse(JSON.parse(text));
    }
    const yaml = () => parseYaml(readFileSync(configPath, "utf8")) as { connectors: unknown[] };

    return {
      secrets,
      secretsDir,
      configPath,
      call,
      listed,
      permissions,
      test,
      yaml,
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

  it("adds a Connector: writes connectors.yaml and the secret, connects, never returns the token", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const daemon = await startDaemon();

    const created = await daemon.call("POST", "/auth/connectors", {
      name: "Example archive",
      url: archive.url,
      token: TOKEN,
    });
    expect(created.status).toBe(200);
    expect(created.text).not.toContain(TOKEN);
    expect(JSON.parse(created.text)).toMatchObject({
      id: "example-archive",
      name: "Example archive",
      status: "connected",
      toolCount: 2,
      hasSecret: true,
      profiles: [],
    });

    expect(daemon.yaml().connectors).toEqual([
      {
        id: "example-archive",
        name: "Example archive",
        url: archive.url,
        secret: "example-archive.token",
      },
    ]);
    expect(daemon.secrets.read("example-archive.token")).toBe(TOKEN);
    expect(readFileSync(daemon.configPath, "utf8")).not.toContain(TOKEN);
    const tools = await daemon.permissions();
    expect(tools.map((tool) => tool.tool)).toContain("example-archive_search_documents");
    expect((await daemon.call("GET", "/auth/connectors")).text).not.toContain(TOKEN);
  });

  it("keeps the other entries and refuses a second Connector with a name already in use", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const calendar = await fakeServer(CALENDAR_TOOLS);
    const daemon = await startDaemon(
      [
        "connectors:",
        "  - id: calendar",
        "    name: Example calendar",
        `    url: ${calendar.url}`,
        "    profiles: [example-member]",
        "",
      ].join("\n"),
    );
    await daemon.member();

    const first = await daemon.call("POST", "/auth/connectors", {
      name: "Archive",
      url: archive.url,
      profiles: ["example-member"],
    });
    const same = await daemon.call("POST", "/auth/connectors", {
      name: "Archive",
      url: archive.url,
    });
    const otherCase = await daemon.call("POST", "/auth/connectors", {
      name: " example CALENDAR ",
      url: archive.url,
    });
    const builtIn = await daemon.call("POST", "/auth/connectors", {
      name: "searxng",
      url: archive.url,
    });
    expect(JSON.parse(first.text)).toMatchObject({ id: "archive", profiles: ["example-member"] });
    for (const refused of [same, otherCase, builtIn]) {
      expect(refused.status).toBe(409);
      expect(JSON.parse(refused.text)).toEqual({ error: "name_in_use" });
    }
    expect(daemon.yaml().connectors).toEqual([
      {
        id: "calendar",
        name: "Example calendar",
        url: calendar.url,
        profiles: ["example-member"],
      },
      { id: "archive", name: "Archive", url: archive.url, profiles: ["example-member"] },
    ]);
    expect(await daemon.listed("calendar")).toMatchObject({ status: "connected", toolCount: 1 });
  });

  it("refuses to rename a Connector to a name another one has, and a file with duplicate names", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon(
      [
        "connectors:",
        "  - id: archive",
        "    name: Archive",
        `    url: ${archive.url}`,
        "  - id: calendar",
        "    name: Calendar",
        `    url: ${archive.url}`,
        "",
      ].join("\n"),
    );

    const clash = await daemon.call("PUT", "/auth/connectors/calendar", { name: "archive" });
    expect(clash.status).toBe(409);
    expect(JSON.parse(clash.text)).toEqual({ error: "name_in_use" });
    const same = await daemon.call("PUT", "/auth/connectors/calendar", { name: "Calendar" });
    expect(same.status).toBe(200);

    writeFileSync(
      daemon.configPath,
      [
        "connectors:",
        "  - id: archive",
        "    name: Same",
        `    url: ${archive.url}`,
        "  - id: calendar",
        "    name: Same",
        `    url: ${archive.url}`,
        "",
      ].join("\n"),
    );
    const refused = await daemon.call("PUT", "/auth/connectors/calendar", { name: "Other" });
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.text)).toEqual({ error: "config_invalid" });
  });

  it("refuses Profiles that don't exist, on create and on update", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon();
    await daemon.member();

    const created = await daemon.call("POST", "/auth/connectors", {
      name: "Archive",
      url: archive.url,
      profiles: ["example-member", "nobody-here"],
    });
    expect(created.status).toBe(400);
    expect(JSON.parse(created.text)).toEqual({ error: "unknown_profile", profile: "nobody-here" });
    expect(existsSync(daemon.configPath)).toBe(false);

    await daemon.call("POST", "/auth/connectors", {
      name: "Archive",
      url: archive.url,
      profiles: ["example-member"],
    });
    const updated = await daemon.call("PUT", "/auth/connectors/archive", {
      profiles: ["typo-member"],
    });
    expect(updated.status).toBe(400);
    expect(JSON.parse(updated.text)).toEqual({ error: "unknown_profile", profile: "typo-member" });
    expect(daemon.yaml().connectors).toEqual([
      { id: "archive", name: "Archive", url: archive.url, profiles: ["example-member"] },
    ]);
  });

  it("refuses to remove a Connector a Subagent's definition names, naming the Subagent", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon(
      ["connectors:", "  - id: archive", "    name: Archive", `    url: ${archive.url}`, ""].join(
        "\n",
      ),
      {
        clerk: CLERK,
      },
    );

    const refused = await daemon.call("DELETE", "/auth/connectors/archive");
    expect(refused.status).toBe(409);
    expect(JSON.parse(refused.text)).toEqual({ error: "in_use_by_agents", agents: ["Clerk"] });
    expect(daemon.yaml().connectors).toHaveLength(1);
  });

  it("refuses an invalid Connector, an invalid file, and an unknown id", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon();

    expect(
      (await daemon.call("POST", "/auth/connectors", { name: "Bad", url: "not a url" })).status,
    ).toBe(400);
    expect(
      (
        await daemon.call("POST", "/auth/connectors", {
          id: "Bad Id",
          name: "Bad",
          url: archive.url,
        })
      ).status,
    ).toBe(400);
    expect((await daemon.call("PUT", "/auth/connectors/missing", { name: "Nothing" })).status).toBe(
      404,
    );
    expect((await daemon.call("DELETE", "/auth/connectors/missing")).status).toBe(404);
    expect(existsSync(daemon.configPath)).toBe(false);

    writeFileSync(daemon.configPath, "connectors:\n  - id: Not A Valid Id\n");
    const refused = await daemon.call("POST", "/auth/connectors", {
      name: "Archive",
      url: archive.url,
    });
    expect(refused.status).toBe(409);
    expect(readFileSync(daemon.configPath, "utf8")).toBe("connectors:\n  - id: Not A Valid Id\n");
  });

  it("edits the name, URL and Profiles, and keeps the old token when none is sent", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const moved = await fakeServer(CALENDAR_TOOLS, TOKEN);
    const daemon = await startDaemon();
    await daemon.member();
    await daemon.call("POST", "/auth/connectors", {
      name: "Example archive",
      url: archive.url,
      token: TOKEN,
    });

    const edited = await daemon.call("PUT", "/auth/connectors/example-archive", {
      name: "Renamed archive",
      url: moved.url,
      profiles: ["example-member"],
    });
    expect(edited.status).toBe(200);
    expect(JSON.parse(edited.text)).toMatchObject({
      id: "example-archive",
      name: "Renamed archive",
      url: moved.url,
      profiles: ["example-member"],
      status: "connected",
      toolCount: 1,
      hasSecret: true,
    });
    expect(daemon.secrets.read("example-archive.token")).toBe(TOKEN);
    expect(daemon.yaml().connectors).toEqual([
      {
        id: "example-archive",
        name: "Renamed archive",
        url: moved.url,
        secret: "example-archive.token",
        profiles: ["example-member"],
      },
    ]);
    const tools = (await daemon.permissions()).map((tool) => tool.tool);
    expect(tools).toContain("example-archive_list_events");
    expect(tools).not.toContain("example-archive_search_documents");
  });

  it("replaces the token in the secret file and reconnects with it", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, NEW_TOKEN);
    const daemon = await startDaemon();
    const created = await daemon.call("POST", "/auth/connectors", {
      name: "Example archive",
      url: archive.url,
      token: TOKEN,
    });
    expect(JSON.parse(created.text)).toMatchObject({ status: "token_rejected" });

    const replaced = await daemon.call("PUT", "/auth/connectors/example-archive", {
      token: NEW_TOKEN,
    });
    expect(replaced.status).toBe(200);
    expect(replaced.text).not.toContain(NEW_TOKEN);
    expect(JSON.parse(replaced.text)).toMatchObject({ status: "connected", toolCount: 2 });
    expect(daemon.secrets.read("example-archive.token")).toBe(NEW_TOKEN);
  });

  it("removes a Connector with its entry, secret file and Tools, but keeps the Tools' rules", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const calendar = await fakeServer(CALENDAR_TOOLS);
    const daemon = await startDaemon();
    await daemon.call("POST", "/auth/connectors", {
      name: "Example archive",
      url: archive.url,
      token: TOKEN,
    });
    await daemon.call("POST", "/auth/connectors", { name: "Example calendar", url: calendar.url });
    await daemon.call("POST", "/auth/permissions/rules", {
      kind: "risk_level",
      tool: "example-archive_search_documents",
      risk: "read",
    });
    expect(existsSync(join(daemon.secretsDir, "example-archive.token"))).toBe(true);

    const removed = await daemon.call("DELETE", "/auth/connectors/example-archive");
    expect(removed.status).toBe(200);

    expect(await daemon.listed("example-archive")).toBeUndefined();
    expect(await daemon.listed("example-calendar")).toMatchObject({ status: "connected" });
    expect(existsSync(join(daemon.secretsDir, "example-archive.token"))).toBe(false);
    expect((daemon.yaml().connectors as { id: string }[]).map((entry) => entry.id)).toEqual([
      "example-calendar",
    ]);
    const kept = (await daemon.permissions()).find(
      (tool) => tool.tool === "example-archive_search_documents",
    );
    expect(kept).toMatchObject({ available: false, baseline: "read" });
  });

  it("tests a draft without saving it, and tells the four outcomes apart", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const gone = await fakeServer(CALENDAR_TOOLS);
    const goneUrl = gone.url;
    await gone.stop();
    const web = await plainWebServer();
    const daemon = await startDaemon();

    expect(await daemon.test({ url: archive.url, token: TOKEN })).toEqual({
      result: "ok",
      tools: ["search_documents", "delete_document"],
      toolCount: 2,
    });
    expect(await daemon.test({ url: archive.url, token: "a-wrong-token" })).toMatchObject({
      result: "token_rejected",
      toolCount: 0,
    });
    expect(await daemon.test({ url: archive.url })).toMatchObject({ result: "token_rejected" });
    expect(await daemon.test({ url: goneUrl })).toMatchObject({ result: "unreachable" });
    expect(await daemon.test({ url: web })).toMatchObject({ result: "not_mcp" });

    expect(existsSync(daemon.configPath)).toBe(false);
    expect(existsSync(join(daemon.secretsDir, "archive.token"))).toBe(false);
    expect((await daemon.permissions()).some((tool) => tool.tool.startsWith("archive_"))).toBe(
      false,
    );
  });

  it("tests an edit with the stored token when no new one is given", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS, TOKEN);
    const daemon = await startDaemon();
    await daemon.call("POST", "/auth/connectors", {
      name: "Example archive",
      url: archive.url,
      token: TOKEN,
    });

    expect(await daemon.test({ url: archive.url, id: "example-archive" })).toMatchObject({
      result: "ok",
      toolCount: 2,
    });
    expect(
      await daemon.test({ url: archive.url, id: "example-archive", token: "wrong" }),
    ).toMatchObject({ result: "token_rejected" });
  });

  it("is for the Owner only", async () => {
    const archive = await fakeServer(ARCHIVE_TOOLS);
    const daemon = await startDaemon();
    const member = await daemon.member();
    const draft = { name: "Archive", url: archive.url };

    for (const [method, path, body] of [
      ["POST", "/auth/connectors", draft],
      ["PUT", "/auth/connectors/archive", { name: "Other" }],
      ["DELETE", "/auth/connectors/archive", undefined],
      ["POST", "/auth/connectors/test", { url: archive.url }],
    ] as const) {
      expect((await daemon.call(method, path, body, member)).status).toBe(403);
      expect((await daemon.call(method, path, body, null)).status).toBe(401);
    }
    expect(existsSync(daemon.configPath)).toBe(false);
  });
});
