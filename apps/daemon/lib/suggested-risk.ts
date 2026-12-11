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
 * Paperless and CalDAV entries come with their Connectors (#167, #168). Shape:
 *
 *     "paperless-mcp": { search_documents: "read", update_document: "write", delete_document: "destructive" },
 */
export const KNOWN_SERVERS: KnownServers = {
  /**
   * dav-mcp 6.0.0 (the CalDAV Connector, `compose.example.yaml`): one entry per Tool it advertises.
   * The server marks its update Tools `destructiveHint`; editing and completing are `write` here.
   * Its contact Tools are listed too, so none of them is ever unclassified.
   */
  "dav-mcp": {
    list_calendars: "read",
    list_events: "read",
    calendar_query: "read",
    freebusy_query: "read",
    calendar_multi_get: "read",
    create_event: "write",
    update_event: "write",
    update_event_raw: "write",
    delete_event: "destructive",
    make_calendar: "write",
    update_calendar: "write",
    delete_calendar: "destructive",
    list_todos: "read",
    todo_query: "read",
    todo_multi_get: "read",
    create_todo: "write",
    update_todo: "write",
    update_todo_raw: "write",
    delete_todo: "destructive",
    list_addressbooks: "read",
    list_contacts: "read",
    addressbook_query: "read",
    addressbook_multi_get: "read",
    create_contact: "write",
    update_contact: "write",
    update_contact_raw: "write",
    delete_contact: "destructive",
  },
};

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
