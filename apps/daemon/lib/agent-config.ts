import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { AgentIdSchema, DEFAULT_MAIN_THREAD_ID, type AgentKind } from "@alfred/protocol";

/** How much of a Subagent's work it passes back to its Main Agent when asked. */
export type ShareWithMainAgent = "full" | "summary" | "never";

/** The Modules an Agent definition may name in its `modules` frontmatter. */
export const AGENT_MODULES = ["shopping-list", "demo-notes"] as const;
export type AgentModule = (typeof AGENT_MODULES)[number];

/** The Connectors an Agent definition may name in its `connectors` frontmatter. */
export const AGENT_CONNECTORS = ["SearXNG"] as const;
export type AgentConnector = (typeof AGENT_CONNECTORS)[number];

/** A pi-subagents-style Markdown Agent definition: YAML frontmatter, then the instructions. */
export interface AgentDefinition {
  name: string;
  description: string;
  /** A Pi `provider/model`; a Subagent without one already has its Main Agent's here. */
  model?: string;
  instructions: string;
  sourcePath: string;
  modules: readonly AgentModule[];
  connectors: readonly AgentConnector[];
  /**
   * The remote Connector ids the definition names; absent when it has no `connectors` list. Only
   * the Connectors the Agent's Profile may use take effect (see remote-connectors).
   */
  remoteConnectors?: readonly string[];
  shareWithMainAgent: ShareWithMainAgent;
}

/** One Subagent as its Main Agent's Tools list it: id, name, and what it does. */
export interface SubagentSummary {
  id: string;
  name: string;
  description: string;
}

/** Bullet list of Subagents for a Main Agent Tool's prompt. */
export function formatSubagentList(subagents: readonly SubagentSummary[]): string {
  return subagents.map((agent) => `- ${agent.id} (${agent.name}): ${agent.description}`).join("\n");
}

/** Which Agent of a Profile acted, in which Thread: what its Approvals name. */
export interface AgentOrigin {
  agentId: string;
  /** The name in the Agent's definition; the Profile's saved appearance overrides it. */
  agentName: string;
  threadId: string;
}

/** One Agent of a Profile, with the Thread it keeps with the Profile. */
export interface ProfileAgent {
  /** `main`, or the Subagent's definition file name without `.md`. */
  id: string;
  kind: AgentKind;
  /** The Main Agent Thread, or the Subagent's single direct Thread. */
  threadId: string;
  definition: AgentDefinition;
  /** A Main Agent's Profile's Subagents, which it may suggest a Handoff to. */
  subagents?: readonly SubagentSummary[];
}

/** The Agent id of every Profile's Main Agent. */
export const MAIN_AGENT_ID = "main";

/** The Owner's Profile id. */
export const OWNER_ID = "owner";

/** The id of a Subagent's single direct Thread with its Profile. */
export function directThreadId(agentId: string): string {
  return `direct:${agentId}`;
}

type AgentFrontmatter = {
  name?: unknown;
  description?: unknown;
  model?: unknown;
  modules?: unknown;
  connectors?: unknown;
  shareWithMainAgent?: unknown;
};

const DEFAULT_AGENTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const PROFILE_MAIN_AGENT_PATH = resolve(DEFAULT_AGENTS_DIR, "profile.example.md");

export interface ResolveMainAgentOptions {
  explicitPath?: string;
  agentsDir?: string;
}

/** Resolve the Main Agent Markdown path: explicit option -> env var -> main.local.md -> main.example.md. */
export function resolveMainAgentDefinitionPath(options: ResolveMainAgentOptions = {}): string {
  const { explicitPath, agentsDir = DEFAULT_AGENTS_DIR } = options;

  if (explicitPath !== undefined && explicitPath.trim().length > 0) {
    const resolved = resolve(explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`Main Agent definition file not found: ${resolved}`);
    }
    return resolved;
  }

  const envPath = process.env.ALFRED_MAIN_AGENT_PATH?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    const resolved = resolve(envPath);
    if (!existsSync(resolved)) {
      throw new Error(
        `Main Agent definition file not found at ALFRED_MAIN_AGENT_PATH: ${resolved}`,
      );
    }
    return resolved;
  }

  const localPath = resolve(agentsDir, "main.local.md");
  if (existsSync(localPath)) {
    return localPath;
  }

  const examplePath = resolve(agentsDir, "main.example.md");
  if (existsSync(examplePath)) {
    return examplePath;
  }

  throw new Error(`Default Main Agent definition file not found: ${examplePath}`);
}

function nameList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  fail: (problem: string) => never,
): T[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return fail(`has a frontmatter "${field}" that is not a list of names`);
  }
  const names = value as string[];
  const unknown = names.find((name) => !allowed.includes(name as T));
  if (unknown !== undefined) {
    return fail(
      `names the unknown ${field.slice(0, -1)} "${unknown}" (known: ${allowed.join(", ")})`,
    );
  }
  return names as T[];
}

function parseFrontmatter(content: string): { frontmatter: AgentFrontmatter; body: string } {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const normalized = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized.startsWith("---")) {
    return { frontmatter: {}, body: normalized };
  }
  const endIndex = normalized.indexOf("\n---", 3);
  if (endIndex === -1) {
    return { frontmatter: {}, body: normalized };
  }
  const yamlString = normalized.slice(4, endIndex);
  const body = normalized.slice(endIndex + 4).trim();
  const parsed: unknown = parseYaml(yamlString);
  const frontmatter: AgentFrontmatter =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  return { frontmatter, body };
}

/**
 * Load and validate one Agent definition file. A Main Agent without `modules` or `connectors` keeps
 * what Main Agents always had: every Module, and every Connector only when `allConnectors` says it
 * is the Owner's. A Subagent gets only what it names.
 */
function loadAgentDefinition(
  sourcePath: string,
  role: "Main Agent" | "Subagent",
  allConnectors = false,
  remoteConnectorIds: readonly string[] = [],
): AgentDefinition {
  const fail = (problem: string): never => {
    throw new Error(`${role} definition "${sourcePath}" ${problem}.`);
  };
  let parsed: { frontmatter: AgentFrontmatter; body: string };
  try {
    parsed = parseFrontmatter(readFileSync(sourcePath, "utf8"));
  } catch (error) {
    return fail(
      `could not be read: ${error instanceof Error ? error.message : String(error)}`.replace(
        /\.$/,
        "",
      ),
    );
  }
  const { frontmatter, body } = parsed;

  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  if (name.length === 0) fail(`is missing a non-empty frontmatter "name"`);

  const description =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (description.length === 0) fail(`is missing a non-empty frontmatter "description"`);

  if (frontmatter.model !== undefined && typeof frontmatter.model !== "string") {
    fail(`has a frontmatter "model" that is not a provider/model`);
  }
  const model =
    typeof frontmatter.model === "string" && frontmatter.model.trim().length > 0
      ? frontmatter.model.trim()
      : undefined;

  const share = frontmatter.shareWithMainAgent ?? "summary";
  if (share !== "full" && share !== "summary" && share !== "never") {
    fail(`has a frontmatter "shareWithMainAgent" other than full, summary or never`);
  }

  const main = role === "Main Agent";
  const modules = nameList(frontmatter.modules, AGENT_MODULES, "modules", fail);
  const named = nameList(
    frontmatter.connectors,
    [...AGENT_CONNECTORS, ...remoteConnectorIds],
    "connectors",
    fail,
  );
  const isBuiltIn = (name: string): name is AgentConnector =>
    (AGENT_CONNECTORS as readonly string[]).includes(name);
  const connectors = named?.filter(isBuiltIn);
  const remoteConnectors = named?.filter((name) => !isBuiltIn(name));

  return {
    name,
    description,
    ...(model !== undefined ? { model } : {}),
    instructions: body.trim(),
    sourcePath,
    modules: modules ?? (main ? AGENT_MODULES : []),
    connectors: connectors ?? (main && allConnectors ? AGENT_CONNECTORS : []),
    ...(remoteConnectors === undefined ? {} : { remoteConnectors }),
    shareWithMainAgent: share as ShareWithMainAgent,
  };
}

/**
 * Load and validate the Owner's Main Agent definition, a pi-subagents-style Markdown file with YAML
 * frontmatter.
 */
export function loadMainAgentDefinition(
  options: ResolveMainAgentOptions = {},
  remoteConnectorIds: readonly string[] = [],
): AgentDefinition {
  return loadAgentDefinition(
    resolveMainAgentDefinitionPath(options),
    "Main Agent",
    true,
    remoteConnectorIds,
  );
}

/**
 * The Subagents defined in `dir`: one `<id>.md` file each, sorted by id. A missing directory means
 * none. Any invalid file, including a file name that is no Agent id, throws naming the file.
 */
export function loadSubagentDefinitions(
  dir: string,
  remoteConnectorIds: readonly string[] = [],
): { id: string; definition: AgentDefinition }[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => {
      const sourcePath = join(dir, file);
      const id = basename(file, ".md");
      if (!AgentIdSchema.safeParse(id).success || id === MAIN_AGENT_ID) {
        throw new Error(
          `Subagent definition "${sourcePath}" needs a file name of lowercase letters, digits and dashes, other than "main.md".`,
        );
      }
      return {
        id,
        definition: loadAgentDefinition(sourcePath, "Subagent", false, remoteConnectorIds),
      };
    });
}

export interface AgentDefinitionsOptions {
  /** The Main Agent definition file of a Profile; by default the Owner's resolves as always. */
  mainAgentPath?: (profileId: string) => string;
  /**
   * The ids of the remote Connectors the Owner configured: the only ones an Agent definition's
   * `connectors` list may name besides the built-in ones.
   */
  remoteConnectorIds?: readonly string[];
}

/**
 * A Profile's directory in the data directory. The Owner's is the data directory itself, where its
 * files were before other Profiles existed.
 */
export function profileDir(dataDir: string, profileId: string): string {
  return profileId === OWNER_ID ? dataDir : join(dataDir, "profiles", profileId);
}

/** Where a Profile's Subagent definitions live in the data directory. */
export function subagentsDir(dataDir: string, profileId: string): string {
  return join(profileDir(dataDir, profileId), "agents");
}

/**
 * Where an Agent's Harness keeps its SQLite file: the Main Agent's beside its Profile's files, as
 * before Subagents, and each Subagent's beside its definition.
 */
export function agentSqlitePath(dataDir: string, profileId: string, agentId: string): string {
  return agentId === MAIN_AGENT_ID
    ? join(profileDir(dataDir, profileId), "main.sqlite")
    : join(subagentsDir(dataDir, profileId), `${agentId}.sqlite`);
}

/**
 * The Agents of every Profile: its Main Agent and the Subagents the Owner defined for it in the data
 * directory. Every Subagent file is read once, here, so an invalid one stops the daemon from
 * starting; files changed later take effect on the next start.
 */
export function openAgentDefinitions(dataDir: string, options: AgentDefinitionsOptions = {}) {
  const remoteIds = options.remoteConnectorIds ?? [];
  const subagents = new Map<string, { id: string; definition: AgentDefinition }[]>();
  const owned = loadSubagentDefinitions(subagentsDir(dataDir, OWNER_ID), remoteIds);
  if (owned.length > 0) subagents.set(OWNER_ID, owned);
  const profilesDir = join(dataDir, "profiles");
  if (existsSync(profilesDir)) {
    for (const profileId of readdirSync(profilesDir).sort()) {
      const defined = loadSubagentDefinitions(subagentsDir(dataDir, profileId), remoteIds);
      if (defined.length > 0) subagents.set(profileId, defined);
    }
  }

  const mains = new Map<string, AgentDefinition>();
  function mainAgent(profileId: string): AgentDefinition {
    const cached = mains.get(profileId);
    if (cached !== undefined) return cached;
    let definition: AgentDefinition;
    if (options.mainAgentPath !== undefined) {
      definition = loadAgentDefinition(
        options.mainAgentPath(profileId),
        "Main Agent",
        profileId === OWNER_ID,
        remoteIds,
      );
    } else if (profileId === OWNER_ID) {
      definition = loadMainAgentDefinition({}, remoteIds);
    } else {
      // Other Profiles' Main Agents share one example definition and the Owner's model.
      const profileMain = loadAgentDefinition(
        PROFILE_MAIN_AGENT_PATH,
        "Main Agent",
        false,
        remoteIds,
      );
      const model = profileMain.model ?? mainAgent(OWNER_ID).model;
      definition = { ...profileMain, ...(model !== undefined ? { model } : {}) };
    }
    mains.set(profileId, definition);
    return definition;
  }

  return {
    /** The names of the Subagents, of any Profile, whose definitions name the Connector `id`. */
    subagentsNaming(connectorId: string): string[] {
      return [...subagents.values()].flatMap((defined) =>
        defined
          .filter(({ definition }) => definition.remoteConnectors?.includes(connectorId) === true)
          .map(({ definition }) => definition.name),
      );
    },

    /** The Profile's Main Agent first, then its Subagents by id. */
    agentsOf(profileId: string): ProfileAgent[] {
      const main = mainAgent(profileId);
      const defined = subagents.get(profileId) ?? [];
      return [
        {
          id: MAIN_AGENT_ID,
          kind: "main",
          threadId: DEFAULT_MAIN_THREAD_ID,
          definition: main,
          subagents: defined.map(({ id, definition }) => ({
            id,
            name: definition.name,
            description: definition.description,
          })),
        },
        ...defined.map(({ id, definition }): ProfileAgent => {
          // A Subagent without a model uses its Main Agent's.
          const model = definition.model ?? main.model;
          return {
            id,
            kind: "sub",
            threadId: directThreadId(id),
            definition: { ...definition, ...(model !== undefined ? { model } : {}) },
          };
        }),
      ];
    },
  };
}

export type AgentDefinitions = ReturnType<typeof openAgentDefinitions>;
