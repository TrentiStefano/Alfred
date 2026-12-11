import type { RiskLevel } from "@alfred/plugin-sdk";

/**
 * Suggested Risk levels for the Tools of MCP servers Alfred knows: the server's name as it
 * announces itself when connecting (`serverInfo.name`), then each of its Tool names (as the server
 * gives them, without the Connector id prefix).
 */
export type KnownServers = Readonly<Record<string, Readonly<Record<string, RiskLevel>>>>;

/**
 * The known servers. A level here is only ever a suggestion: it reaches a Tool's baseline when the
 * Owner accepts the Connector's suggested levels. Add a server by its announced name with one entry
 * per Tool: `read` for search, list and get; `write` for create, edit, tag, complete and upload;
 * `destructive` for delete.
 *
 * Paperless and CalDAV entries are added with their Connectors (#167, #168). Shape:
 *
 *     "paperless-mcp": { search_documents: "read", update_document: "write", delete_document: "destructive" },
 */
export const KNOWN_SERVERS: KnownServers = {};

/** The annotations an MCP server may attach to a Tool. */
export interface ToolHints {
  readOnlyHint?: boolean | undefined;
  destructiveHint?: boolean | undefined;
}

/**
 * The Risk level to suggest for a Tool: the known server's entry, else what the server's own hints
 * say (`readOnlyHint` → `read`, `destructiveHint` → `destructive`, an explicit non-destructive
 * write → `write`), else none. Hints are the server's claim, so they pre-fill a suggestion and never
 * set a level.
 */
export function suggestRisk(
  serverName: string | undefined,
  tool: string,
  hints: ToolHints | undefined,
  known: KnownServers = KNOWN_SERVERS,
): RiskLevel | undefined {
  const fromTable = serverName === undefined ? undefined : known[serverName]?.[tool];
  if (fromTable !== undefined) return fromTable;
  if (hints?.readOnlyHint === true) return "read";
  if (hints?.destructiveHint === true) return "destructive";
  if (hints?.destructiveHint === false) return "write";
  return undefined;
}
