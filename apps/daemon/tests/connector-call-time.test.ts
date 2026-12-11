import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  type ConnectorAccess,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer } from "./fake-mcp-server.ts";

const MEMBER = "example-member";

const yaml = (url: string, profiles: string[]) =>
  [
    "connectors:",
    "  - id: archive",
    "    name: Example archive",
    `    url: ${url}`,
    ...(profiles.length === 0 ? [] : ["    profiles:", ...profiles.map((p) => `      - ${p}`)]),
    "",
  ].join("\n");

/** What a built runtime holds: the Tools of the extension, run as the Agent's turn would. */
type Runnable = { tools: { name: string; execute(args: unknown): Promise<unknown> }[] };

describe("Connector Tool calls are checked as they are made", () => {
  const dirs: string[] = [];
  const fakes: FakeMcpServer[] = [];
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A Connector for the member, and the Tools a runtime built now would be handed. */
  async function setup() {
    const fake = await startFakeMcpServer({
      tools: [{ name: "search_documents" }, { name: "delete_document" }],
    });
    fakes.push(fake);
    const dir = mkdtempSync(join(tmpdir(), "alfred-call-time-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"));
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(configPath, yaml(fake.url, [MEMBER]));
    const connectors = createRemoteConnectors({
      configPath,
      secrets: openFileSecretStore(join(dir, "secrets")),
      catalog: createToolCatalog(),
    });
    closers.push(() => connectors.close());
    await connectors.start();
    const access: ConnectorAccess = { username: MEMBER, owner: false };
    const [built] = connectors.extensionsFor(access) as unknown as Runnable[];
    const call = (tool: string) => {
      const registered = built?.tools.find((candidate) => candidate.name === tool);
      if (registered === undefined) throw new Error(`no Tool ${tool}`);
      return registered.execute({});
    };
    return { fake, configPath, connectors, call };
  }

  it("refuses a built runtime's call once the Owner took the Profile off the Connector", async () => {
    const { fake, configPath, connectors, call } = await setup();
    await call("archive_search_documents");
    expect(fake.calls).toHaveLength(1);

    writeFileSync(configPath, yaml(fake.url, []));
    await connectors.reload();

    await expect(call("archive_search_documents")).rejects.toThrow(
      "Example archive isn't available to you.",
    );
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses a call to a Connector that was removed, without calling the server", async () => {
    const { fake, configPath, connectors, call } = await setup();
    writeFileSync(configPath, "connectors: []\n");
    await connectors.reload();

    await expect(call("archive_search_documents")).rejects.toThrow("isn't available");
    expect(fake.calls).toEqual([]);
  });

  it("refuses a Tool its server no longer lists, without calling the server", async () => {
    const { fake, connectors, call } = await setup();
    fake.setTools([{ name: "search_documents" }]);
    await connectors.reload({ force: true });

    await expect(call("archive_delete_document")).rejects.toThrow("no longer offers this Tool");
    expect(fake.calls).toEqual([]);
  });
});
