import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  type ProfileAccess,
  type RuntimeAgent,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-access-owner-password";
const MEMBER = "example-member";
const OTHER = "example-other";

const ARCHIVE_TOOL = "archive_search_documents";
const VAULT_TOOL = "vault_search_documents";

/** Two Connectors on one fake server: `archive` for the member, `vault` for the Owner only. */
const CONNECTORS_YAML = (url: string) =>
  [
    "connectors:",
    "  - id: archive",
    "    name: Example archive",
    `    url: ${url}`,
    "    profiles:",
    `      - ${MEMBER}`,
    "  - id: vault",
    "    name: Example vault",
    `    url: ${url}`,
    "",
  ].join("\n");

const subagent = (name: string, connectors?: string) =>
  `---\nname: ${name}\ndescription: ${name}.\nmodel: example/model\n${
    connectors === undefined ? "" : `connectors: ${connectors}\n`
  }---\n\nYou are ${name}.\n`;

describe("Which Profiles and Agents get a Connector", () => {
  const dirs: string[] = [];
  const fakes: FakeMcpServer[] = [];
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A data directory with members, their Subagent definitions and the two Connectors. */
  async function setup(
    subagents: {
      owner?: Record<string, string>;
      [MEMBER]?: Record<string, string>;
    } = {},
  ) {
    const fake = await startFakeMcpServer({
      tools: [{ name: "search_documents", title: "Search documents" }],
    });
    fakes.push(fake);
    const dir = mkdtempSync(join(tmpdir(), "alfred-connector-access-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"), { recursive: true });
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(configPath, CONNECTORS_YAML(fake.url));

    function write(base: string, files: Record<string, string> | undefined): void {
      if (files === undefined) return;
      mkdirSync(join(base, "agents"), { recursive: true });
      for (const [id, text] of Object.entries(files)) {
        writeFileSync(join(base, "agents", `${id}.md`), text);
      }
    }

    const catalog = createToolCatalog();
    const connectors = createRemoteConnectors({
      configPath,
      secrets: openFileSecretStore(join(dir, "secrets")),
      catalog,
    });
    closers.push(() => connectors.close());
    await connectors.start();

    const seen: { profileId: string; agent: RuntimeAgent }[] = [];
    const open = (): ProfileAccess => {
      const access = openProfileRuntimes(
        dir,
        (_path, profileId, _store, agent) => {
          seen.push({ profileId, agent });
          return Promise.reject(new Error("no runtime in this test"));
        },
        { toolCatalog: catalog, remoteConnectors: connectors },
      );
      closers.push(() => access.close());
      return access;
    };

    // Profiles get random ids, so create them first, then write their definitions and reopen.
    const first = open();
    await first.store.bootstrap("owner", OWNER_PASSWORD);
    const owner = await first.store.signIn("owner", OWNER_PASSWORD);
    if (owner === undefined) throw new Error("owner could not sign in");
    const ids: Record<string, string> = {};
    for (const username of [MEMBER, OTHER]) {
      await first.store.create(owner.token, username, "a-temporary-member-password");
      const target = first.store.appearanceProfile(owner.token, username);
      if (typeof target === "string") throw new Error(`no profile ${username}`);
      ids[username] = target.id;
    }
    write(dir, subagents.owner);
    write(join(dir, "profiles", ids[MEMBER] ?? ""), subagents[MEMBER]);
    return { seen, ids, open };
  }

  /** The Connector Tools of one Agent, as its listing shows them. */
  function connectorToolsOf(profiles: ProfileAccess, profileId: string, agentId: string) {
    const agent = profiles.agentsOf(profileId).find((candidate) => candidate.id === agentId);
    if (agent === undefined) throw new Error(`no Agent ${agentId}`);
    return agent.tools.filter((tool) => tool.startsWith("archive_") || tool.startsWith("vault_"));
  }

  it("offers a Connector no Profile is listed on to the Owner's Agents only", async () => {
    const { open, ids } = await setup();
    const profiles = open();

    expect(connectorToolsOf(profiles, "owner", "main")).toEqual([ARCHIVE_TOOL, VAULT_TOOL]);
    expect(connectorToolsOf(profiles, ids[MEMBER] ?? "", "main")).toEqual([ARCHIVE_TOOL]);
    expect(connectorToolsOf(profiles, ids[OTHER] ?? "", "main")).toEqual([]);
  });

  it("gives a listed Profile's Main Agent the Connector's Tools, not another Profile's", async () => {
    const { open, seen, ids } = await setup();
    const profiles = open();

    await profiles.runtimeFor(ids[MEMBER] ?? "").catch(() => undefined);
    await profiles.runtimeFor(ids[OTHER] ?? "").catch(() => undefined);

    const extensionsOf = (profileId: string) =>
      seen
        .filter((entry) => entry.profileId === profileId && entry.agent.id === "main")
        .flatMap((entry) => entry.agent.connectorTools ?? [])
        .map((extension) => extension.name);
    expect(extensionsOf(ids[MEMBER] ?? "")).toEqual(["connector-archive"]);
    expect(extensionsOf(ids[OTHER] ?? "")).toEqual([]);
  });

  it("gives a Subagent only the Connectors its definition names", async () => {
    const { open } = await setup({
      owner: {
        bare: subagent("Bare"),
        archivist: subagent("Archivist", "[archive]"),
        both: subagent("Both", "[archive, vault]"),
      },
    });
    const profiles = open();

    expect(connectorToolsOf(profiles, "owner", "bare")).toEqual([]);
    expect(connectorToolsOf(profiles, "owner", "archivist")).toEqual([ARCHIVE_TOOL]);
    expect(connectorToolsOf(profiles, "owner", "both")).toEqual([ARCHIVE_TOOL, VAULT_TOOL]);
  });

  it("never gives an Agent a Connector its Profile may not use, whatever its definition says", async () => {
    const { open, ids } = await setup({
      [MEMBER]: { greedy: subagent("Greedy", "[archive, vault]") },
    });
    const profiles = open();

    expect(connectorToolsOf(profiles, ids[MEMBER] ?? "", "greedy")).toEqual([ARCHIVE_TOOL]);
  });

  it("reports an Agent definition naming an unknown Connector id, naming the file", async () => {
    const { open } = await setup({
      owner: { typo: subagent("Typo", "[archiv]") },
    });

    expect(open).toThrow(/typo\.md" names the unknown connector "archiv"/);
  });

  it("still accepts SearXNG beside a Connector id", async () => {
    const { open } = await setup({
      owner: { both: subagent("Both", "[SearXNG, archive]") },
    });
    const profiles = open();

    expect(connectorToolsOf(profiles, "owner", "both")).toEqual([ARCHIVE_TOOL]);
  });

  it("lists the Connectors a definition may name", async () => {
    const { open } = await setup({ owner: { typo: subagent("Typo", "[nope]") } });

    expect(open).toThrow(/known: SearXNG, archive, vault/);
  });
});
