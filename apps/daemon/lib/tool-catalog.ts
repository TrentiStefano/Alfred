import type { RiskLevel } from "@alfred/plugin-sdk";
import type { ToolSource } from "@alfred/protocol";

/** A Tool Alfred registers for an Agent: its name, plain label, built-in Risk level and source. */
export interface CatalogTool {
  readonly name: string;
  readonly label: string;
  readonly risk: RiskLevel;
  readonly source: ToolSource;
}

const NOTES_DEMO: ToolSource = { kind: "module", name: "Notes demo" };
const SHOPPING_LIST: ToolSource = { kind: "module", name: "Shopping List" };
const SEARXNG: ToolSource = { kind: "connector", name: "SearXNG" };

/** The fake `write` Tool on the Main Agent, which exercises the Approval loop on fake data. */
export const SAVE_NOTE_TOOL = {
  name: "alfred_save_note",
  label: "Save a note",
  risk: "write",
  source: NOTES_DEMO,
} as const satisfies CatalogTool;

/** The fake `destructive` Tool, whose Approval needs the Profile's password. */
export const DELETE_NOTE_TOOL = {
  name: "alfred_delete_note",
  label: "Delete a note",
  risk: "destructive",
  source: NOTES_DEMO,
} as const satisfies CatalogTool;

/** The fixed shape of a Shopping List batch on an Approval card. */
export const SHOPPING_BATCH_TOOL = {
  name: "shopping_list_add_batch",
  label: "Add to a Shopping List",
  risk: "write",
  source: SHOPPING_LIST,
} as const satisfies CatalogTool;

export const SEARXNG_SEARCH_TOOL = {
  name: "searxng_web_search",
  label: "Search the web",
  risk: "read",
  source: SEARXNG,
} as const satisfies CatalogTool;

/**
 * Every Tool the daemon registers for any Agent. Agents' runtimes start lazily, so this list is
 * static: the Permissions page and the Approval gate both read it, and a Tool missing from it
 * whose rules are still stored shows as "Not available".
 */
export const TOOL_CATALOG: readonly CatalogTool[] = [
  SAVE_NOTE_TOOL,
  DELETE_NOTE_TOOL,
  {
    name: "shopping_list_find",
    label: "Find Shopping Lists",
    risk: "read",
    source: SHOPPING_LIST,
  },
  SHOPPING_BATCH_TOOL,
  {
    name: "shopping_list_propose_batch",
    label: "Propose a Shopping List batch",
    risk: "write",
    source: SHOPPING_LIST,
  },
  {
    name: "shopping_list_suggest_pin",
    label: "Suggest pinning the Shopping List",
    risk: "write",
    source: SHOPPING_LIST,
  },
  SEARXNG_SEARCH_TOOL,
];

const BY_NAME = new Map(TOOL_CATALOG.map((tool) => [tool.name, tool]));

/** The catalog entry for `name`, or `undefined` when Alfred no longer registers it. */
export function catalogTool(name: string): CatalogTool | undefined {
  return BY_NAME.get(name);
}

/**
 * The Tools whose calls the Approval gate routes by the shared rules. A Shopping List batch is
 * routed by the same rules when it is submitted, since it parks as a batch rather than a call.
 */
export const GATED_TOOLS: ReadonlyMap<string, CatalogTool> = new Map(
  [SAVE_NOTE_TOOL, DELETE_NOTE_TOOL, SEARXNG_SEARCH_TOOL].map((tool) => [tool.name, tool]),
);
