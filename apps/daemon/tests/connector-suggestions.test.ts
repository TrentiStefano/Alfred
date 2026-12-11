import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
  AcceptedSuggestionsSchema,
  PermissionsSchema,
  ProfileSessionSchema,
  RuleHistorySchema,
  type ToolRules,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
  type KnownServers,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer, type FakeMcpTool } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-suggestions-owner-password";
const TOKEN = "example-suggestions-token-0123456789";
const CONNECTOR = "Example archive";

const HINTED_TOOLS: FakeMcpTool[] = [
  { name: "search_documents", annotations: { readOnlyHint: true } },
  { name: "delete_document", annotations: { destructiveHint: true } },
  { name: "tag_document", annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "mystery_action" },
];

describe("Connector Tool suggestions on the Permissions page", () => {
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

  async function startDaemon(options: { tools: FakeMcpTool[]; knownServers?: KnownServers }) {
    const archive = await startFakeMcpServer({ tools: options.tools, token: TOKEN });
    fakes.push(archive);
    const dir = mkdtempSync(join(tmpdir(), "alfred-suggestions-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"), { recursive: true });
    const secrets = openFileSecretStore(join(dir, "secrets"));
    secrets.write("archive.token", TOKEN);
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(
      configPath,
      [
        "connectors:",
        "  - id: archive",
        `    name: ${CONNECTOR}`,
        `    url: ${archive.url}`,
        "    secret: archive.token",
        "",
      ].join("\n"),
    );

    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    const catalog = createToolCatalog();
    const connectors = createRemoteConnectors({
      configPath,
      secrets,
      catalog,
      ...(options.knownServers === undefined ? {} : { knownServers: options.knownServers }),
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

    async function request(path: string, body?: unknown, token = owner.token) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    }

    async function tools(): Promise<ToolRules[]> {
      return PermissionsSchema.parse(JSON.parse((await request("/auth/permissions")).text)).tools;
    }

    return {
      archive,
      connectors,
      request,
      tools,
      accept: (connector = CONNECTOR, token = owner.token) =>
        request("/auth/permissions/accept-suggestions", { connector }, token),
      async tool(name: string): Promise<ToolRules | undefined> {
        return (await tools()).find((rules) => rules.tool === name);
      },
      async addMember() {
        await profiles.store.create(owner.token, "example-member", "a-temporary-member-password");
        const temporary = await signIn("example-member", "a-temporary-member-password");
        const response = await fetch(`${origin}/auth/password`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${temporary.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ password: "example-member-password" }),
        });
        return ProfileSessionSchema.parse(await response.json()).token;
      },
    };
  }

  it("marks a new Connector Tool unclassified and destructive, suggesting a level from its hints", async () => {
    const daemon = await startDaemon({ tools: HINTED_TOOLS });

    expect(await daemon.tool("archive_search_documents")).toMatchObject({
      unclassified: true,
      suggestedRisk: "read",
      baseline: null,
      effectiveRisk: "destructive",
    });
    expect(await daemon.tool("archive_delete_document")).toMatchObject({
      unclassified: true,
      suggestedRisk: "destructive",
      effectiveRisk: "destructive",
    });
    expect(await daemon.tool("archive_tag_document")).toMatchObject({
      unclassified: true,
      suggestedRisk: "write",
    });
    const mystery = await daemon.tool("archive_mystery_action");
    expect(mystery).toMatchObject({ unclassified: true, effectiveRisk: "destructive" });
    expect(mystery).not.toHaveProperty("suggestedRisk");
    // Built-in Tools are never unclassified.
    expect(await daemon.tool("alfred_save_note")).toMatchObject({ unclassified: false });
  });

  it("suggests from the known server's table for a Tool without hints", async () => {
    const daemon = await startDaemon({
      tools: HINTED_TOOLS,
      knownServers: {
        "fake-mcp": {
          search_documents: "read",
          delete_document: "destructive",
          tag_document: "write",
          mystery_action: "write",
        },
      },
    });

    expect(await daemon.tool("archive_mystery_action")).toMatchObject({ suggestedRisk: "write" });
    expect(await daemon.tool("archive_tag_document")).toMatchObject({ suggestedRisk: "write" });
  });

  it("lets the table win over a contradicting hint, and ignores a table without the Tool", async () => {
    const daemon = await startDaemon({
      tools: [
        { name: "search_documents", annotations: { destructiveHint: true } },
        { name: "list_tags", annotations: { readOnlyHint: true } },
      ],
      knownServers: { "fake-mcp": { search_documents: "read" } },
    });

    expect(await daemon.tool("archive_search_documents")).toMatchObject({ suggestedRisk: "read" });
    // The server is known but the table has no entry: the hint still pre-fills the suggestion.
    expect(await daemon.tool("archive_list_tags")).toMatchObject({ suggestedRisk: "read" });
  });

  it("accepts the suggested levels as the Owner's baselines, recorded in the history", async () => {
    const daemon = await startDaemon({ tools: HINTED_TOOLS });

    const accepted = await daemon.accept();
    expect(accepted.status).toBe(200);
    const { tools: changed } = AcceptedSuggestionsSchema.parse(JSON.parse(accepted.text));
    expect(changed.map((rules) => rules.tool).sort()).toEqual([
      "archive_delete_document",
      "archive_search_documents",
      "archive_tag_document",
    ]);

    expect(await daemon.tool("archive_search_documents")).toMatchObject({
      unclassified: false,
      baseline: "read",
      effectiveRisk: "read",
    });
    expect(await daemon.tool("archive_tag_document")).toMatchObject({
      baseline: "write",
      effectiveRisk: "write",
    });
    expect(await daemon.tool("archive_delete_document")).toMatchObject({
      unclassified: false,
      baseline: "destructive",
    });
    // No suggestion, so it stays unclassified and destructive.
    expect(await daemon.tool("archive_mystery_action")).toMatchObject({
      unclassified: true,
      baseline: null,
      effectiveRisk: "destructive",
    });

    const history = RuleHistorySchema.parse(
      JSON.parse((await daemon.request("/auth/permissions/history")).text),
    );
    expect(
      history.changes.map(({ tool, kind, actor, from, to }) => ({ tool, kind, actor, from, to })),
    ).toEqual(
      expect.arrayContaining([
        {
          tool: "archive_search_documents",
          kind: "risk_level",
          actor: "owner",
          from: null,
          to: "read",
        },
        {
          tool: "archive_tag_document",
          kind: "risk_level",
          actor: "owner",
          from: null,
          to: "write",
        },
      ]),
    );
    expect(history.changes).toHaveLength(3);
  });

  it("keeps a level the Owner already set when accepting the others", async () => {
    const daemon = await startDaemon({ tools: HINTED_TOOLS });
    await daemon.request("/auth/permissions/rules", {
      kind: "risk_level",
      tool: "archive_search_documents",
      risk: "write",
    });

    await daemon.accept();

    expect(await daemon.tool("archive_search_documents")).toMatchObject({ baseline: "write" });
  });

  it("refuses a Profile that isn't the Owner and an unknown Connector", async () => {
    const daemon = await startDaemon({ tools: HINTED_TOOLS });
    const member = await daemon.addMember();

    const refused = await daemon.accept(CONNECTOR, member);
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text)).toEqual({ error: "rule_owner_only" });
    expect(await daemon.tool("archive_search_documents")).toMatchObject({ baseline: null });

    const unknown = await daemon.accept("Nothing here");
    expect(unknown.status).toBe(200);
    expect(AcceptedSuggestionsSchema.parse(JSON.parse(unknown.text)).tools).toEqual([]);
  });

  it("shows a Tool that left its server as not available with its rules kept, and a new Tool as unclassified", async () => {
    const daemon = await startDaemon({ tools: HINTED_TOOLS });
    await daemon.accept();

    daemon.archive.setTools([
      { name: "search_documents", annotations: { readOnlyHint: true } },
      { name: "merge_documents", annotations: { destructiveHint: true } },
    ]);
    // A server upgrade is picked up when the daemon reconnects to it.
    await daemon.connectors.reload({ force: true });

    expect(await daemon.tool("archive_delete_document")).toMatchObject({
      available: false,
      baseline: "destructive",
    });
    expect(await daemon.tool("archive_tag_document")).toMatchObject({
      available: false,
      baseline: "write",
    });
    expect(await daemon.tool("archive_search_documents")).toMatchObject({
      available: true,
      baseline: "read",
      unclassified: false,
    });
    expect(await daemon.tool("archive_merge_documents")).toMatchObject({
      available: true,
      unclassified: true,
      effectiveRisk: "destructive",
      suggestedRisk: "destructive",
    });
  });
});
