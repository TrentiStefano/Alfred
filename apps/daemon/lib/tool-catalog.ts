import type { RiskLevel } from "@alfred/plugin-sdk";
import type { ToolSource } from "@alfred/protocol";
import type { AgentDefinition, AgentModule } from "./agent-config.ts";

/** A Tool Alfred registers for an Agent: its name, plain label, status label, Risk level and source. */
export interface CatalogTool {
  readonly name: string;
  readonly label: string;
  readonly activityLabel: string;
  readonly risk: RiskLevel;
  readonly source: ToolSource;
  /**
   * For a remote Connector's Tool: the Risk level Alfred suggests, from its known server's table
   * or the server's hints. It never applies by itself: the Tool is `destructive` until classified.
   */
  readonly suggestedRisk?: RiskLevel;
  /**
   * For a remote Connector's Tool that Alfred itself provides (not the server): its `risk` is
   * Alfred's own decision, so it is never unclassified and needs no suggestion.
   */
  readonly fixedRisk?: true;
}

const NOTES_DEMO: ToolSource = { kind: "module", name: "Notes demo" };
const SHOPPING_LIST: ToolSource = { kind: "module", name: "Shopping List" };
const TRIGGERS: ToolSource = { kind: "module", name: "Triggers" };
const SEARXNG: ToolSource = { kind: "connector", name: "SearXNG" };

/** The fake `write` Tool on the Main Agent, which exercises the Approval loop on fake data. */
export const SAVE_NOTE_TOOL = {
  name: "alfred_save_note",
  label: "Save a note",
  activityLabel: "Saving a note…",
  risk: "write",
  source: NOTES_DEMO,
} as const satisfies CatalogTool;

/** The fake `destructive` Tool, whose Approval needs the Profile's password. */
export const DELETE_NOTE_TOOL = {
  name: "alfred_delete_note",
  label: "Delete a note",
  activityLabel: "Deleting a note…",
  risk: "destructive",
  source: NOTES_DEMO,
} as const satisfies CatalogTool;

/** The fixed shape of a Shopping List batch on an Approval card. */
export const SHOPPING_BATCH_TOOL = {
  name: "shopping_list_add_batch",
  label: "Add to a Shopping List",
  activityLabel: "Updating a Shopping List…",
  risk: "write",
  source: SHOPPING_LIST,
} as const satisfies CatalogTool;

export const SEARXNG_SEARCH_TOOL = {
  name: "searxng_web_search",
  label: "Search the web",
  activityLabel: "Searching the web…",
  risk: "read",
  source: SEARXNG,
} as const satisfies CatalogTool;

/** The Tools a Main Agent manages its Profile's Triggers with; a Subagent never has them. */
export const TRIGGER_LIST_TOOL = {
  name: "trigger_list",
  label: "List Triggers",
  activityLabel: "Checking the Triggers…",
  risk: "read",
  source: TRIGGERS,
} as const satisfies CatalogTool;

export const TRIGGER_CREATE_TOOL = {
  name: "trigger_create",
  label: "Create a Trigger",
  activityLabel: "Creating a Trigger…",
  risk: "write",
  source: TRIGGERS,
} as const satisfies CatalogTool;

export const TRIGGER_UPDATE_TOOL = {
  name: "trigger_update",
  label: "Change a Trigger",
  activityLabel: "Changing a Trigger…",
  risk: "write",
  source: TRIGGERS,
} as const satisfies CatalogTool;

export const TRIGGER_PAUSE_TOOL = {
  name: "trigger_pause",
  label: "Pause or resume a Trigger",
  activityLabel: "Pausing or resuming a Trigger…",
  risk: "write",
  source: TRIGGERS,
} as const satisfies CatalogTool;

export const TRIGGER_DELETE_TOOL = {
  name: "trigger_delete",
  label: "Delete a Trigger",
  activityLabel: "Deleting a Trigger…",
  risk: "write",
  source: TRIGGERS,
} as const satisfies CatalogTool;

/** The Tools Alfred builds in: its Modules' and its built-in Connectors'. */
const BUILT_IN_TOOLS: readonly CatalogTool[] = [
  SAVE_NOTE_TOOL,
  DELETE_NOTE_TOOL,
  {
    name: "shopping_list_find",
    label: "Find Shopping Lists",
    activityLabel: "Checking the Shopping Lists…",
    risk: "read",
    source: SHOPPING_LIST,
  },
  SHOPPING_BATCH_TOOL,
  {
    name: "shopping_list_propose_batch",
    label: "Propose a Shopping List batch",
    activityLabel: "Drafting Shopping List items…",
    risk: "write",
    source: SHOPPING_LIST,
  },
  {
    name: "shopping_list_suggest_pin",
    label: "Suggest pinning the Shopping List",
    activityLabel: "Suggesting a Shopping List to pin…",
    risk: "write",
    source: SHOPPING_LIST,
  },
  SEARXNG_SEARCH_TOOL,
  TRIGGER_LIST_TOOL,
  TRIGGER_CREATE_TOOL,
  TRIGGER_UPDATE_TOOL,
  TRIGGER_PAUSE_TOOL,
  TRIGGER_DELETE_TOOL,
];

/**
 * The built-in Tools whose calls the Approval gate routes by the shared rules. A Shopping List
 * batch is routed by the same rules when it is submitted, since it parks as a batch rather than a
 * call.
 */
const GATED_BUILT_IN: ReadonlySet<string> = new Set(
  [
    SAVE_NOTE_TOOL,
    DELETE_NOTE_TOOL,
    SEARXNG_SEARCH_TOOL,
    TRIGGER_CREATE_TOOL,
    TRIGGER_UPDATE_TOOL,
    TRIGGER_PAUSE_TOOL,
    TRIGGER_DELETE_TOOL,
  ].map((tool) => tool.name),
);

/**
 * Every Tool the daemon can register for an Agent: the built-in ones, then each remote Connector's,
 * which change while the daemon runs. The Permissions page, the Approval gate and the status line
 * all read it. A Tool of a Connector the daemon doesn't install, or one no longer registered whose
 * rules are still stored, shows as "Not available".
 */
export interface ToolCatalog {
  /** Every Tool registered now, built-in ones first. */
  all(): readonly CatalogTool[];
  /** The entry for `name`, or `undefined` when Alfred no longer registers it. */
  get(name: string): CatalogTool | undefined;
  /**
   * The entry for `name` when the Approval gate routes its calls by the shared rules, labelled as
   * its Approval card shows it.
   */
  gated(name: string): CatalogTool | undefined;
  /**
   * Whether the shared rules decide calls to the catalog Tool `name`: the gate's Tools and the
   * Shopping List batch. The other Shopping List Tools are never routed, so rules for them would
   * do nothing.
   */
  isGoverned(name: string): boolean;
  /**
   * Whether the daemon installs the Tool `name` now: a Module's Tools always, a built-in
   * Connector's while it is enabled, a remote Connector's while it is registered.
   */
  isInstalled(name: string): boolean;
  /** Whether `name` is a Tool a remote Connector registers now, which the Owner must classify. */
  isRemote(name: string): boolean;
  /**
   * Why a remote Connector's Tool can't be used now (its server is down or refuses the token), or
   * `undefined` when it can. The Tool stays in the catalog so its rules stay visible.
   */
  unavailableReason(name: string): string | undefined;
  /** Mark a remote Connector's Tools unusable for `reason`, or usable again with `null`. */
  setConnectorUnavailable(connector: string, reason: string | null): void;
  /**
   * Say why the Tools of the remote Connector `connectorId` are unknown: it never answered, so
   * none are registered, but rules stored for its Tools (named `<id>_…`) show `reason`. `null`
   * clears it.
   */
  setConnectorSilent(connectorId: string, reason: string | null): void;
  /** Replace the Tools a remote Connector registers, by its source name; `[]` removes them. */
  setConnectorTools(connector: string, tools: readonly CatalogTool[]): void;
  /** Hear every change to the registered Tools; returns a function that stops listening. */
  onChange(listener: () => void): () => void;
}

/** A catalog holding the built-in Tools; `enabledConnectors` names the built-in Connectors installed. */
export function createToolCatalog(enabledConnectors: readonly string[] = []): ToolCatalog {
  const connectorTools = new Map<string, readonly CatalogTool[]>();
  const unavailable = new Map<string, string>();
  const silent = new Map<string, string>();
  const listeners = new Set<() => void>();
  let byName = new Map(BUILT_IN_TOOLS.map((tool) => [tool.name, tool]));
  let remote = new Set<string>();

  function gated(name: string): CatalogTool | undefined {
    const tool = byName.get(name);
    if (tool === undefined) return undefined;
    if (GATED_BUILT_IN.has(name)) return tool;
    // An Approval card names a remote Connector's Tool with its Connector: "Paperless · Delete…".
    return remote.has(name) ? { ...tool, label: `${tool.source.name} · ${tool.label}` } : undefined;
  }

  return {
    all: () => [...byName.values()],
    get: (name) => byName.get(name),
    gated,
    isGoverned: (name) => gated(name) !== undefined || name === SHOPPING_BATCH_TOOL.name,
    isRemote: (name) => remote.has(name),
    unavailableReason(name) {
      const tool = byName.get(name);
      if (tool === undefined) {
        for (const [id, reason] of silent) if (name.startsWith(`${id}_`)) return reason;
        return undefined;
      }
      return remote.has(name) ? unavailable.get(tool.source.name) : undefined;
    },
    setConnectorSilent(connectorId, reason) {
      if (reason === null) silent.delete(connectorId);
      else silent.set(connectorId, reason);
    },
    setConnectorUnavailable(connector, reason) {
      if (reason === null) unavailable.delete(connector);
      else unavailable.set(connector, reason);
      for (const listener of listeners) listener();
    },
    isInstalled(name) {
      const tool = byName.get(name);
      if (tool === undefined) return false;
      return (
        tool.source.kind === "module" ||
        (remote.has(name) && !unavailable.has(tool.source.name)) ||
        enabledConnectors.includes(tool.source.name)
      );
    },
    setConnectorTools(connector, tools) {
      if (tools.length === 0) connectorTools.delete(connector);
      else connectorTools.set(connector, tools);
      const registered = [...connectorTools.values()].flat();
      byName = new Map([...BUILT_IN_TOOLS, ...registered].map((tool) => [tool.name, tool]));
      remote = new Set(registered.map((tool) => tool.name));
      for (const listener of listeners) listener();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The Module each Agent-definition Module name stands for. */
const MODULE_SOURCES: Readonly<Record<AgentModule, ToolSource>> = {
  "shopping-list": SHOPPING_LIST,
  "demo-notes": NOTES_DEMO,
};

/** Whether an Agent with `definition` has `tool`: one of its Modules' or Connectors' Tools. */
export function agentHasTool(
  definition: Pick<AgentDefinition, "modules" | "connectors">,
  tool: CatalogTool,
): boolean {
  if (tool.source.kind === "connector") {
    return definition.connectors.some((name) => name === tool.source.name);
  }
  return definition.modules.some((name) => MODULE_SOURCES[name].name === tool.source.name);
}
