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
 * Entries come with their Connectors. Shape:
 *
 *     "paperless-mcp": { search_documents: "read", update_document: "write", delete_document: "destructive" },
 */
export const KNOWN_SERVERS: KnownServers = {
  /**
   * paperless-mcp 0.1.1 (the Paperless Connector, `compose.example.yaml`): every Tool, including the
   * delete Tools it only offers when `PAPERLESS_MCP_ENABLE_DELETE` is set. The server marks its
   * update Tools `destructiveHint`; editing is `write` here. Beyond deleting, `destructive` also
   * covers what rewrites or loses stored data (merge, rotate, remove pages, remove a custom field
   * value, reprocess) and what exposes a document outside Paperless (share links).
   */
  "paperless-mcp": {
    search_documents: "read",
    get_document: "read",
    get_document_content: "read",
    get_document_metadata: "read",
    get_document_notes: "read",
    get_document_history: "read",
    find_similar_documents: "read",
    download_document: "read",
    get_document_thumbnail: "read",
    get_next_asn: "read",
    upload_document: "write",
    update_document: "write",
    add_document_note: "write",
    delete_document: "destructive",
    delete_document_note: "destructive",
    search_everywhere: "read",
    search_autocomplete: "read",
    list_tags: "read",
    create_tag: "write",
    update_tag: "write",
    delete_tag: "destructive",
    list_correspondents: "read",
    create_correspondent: "write",
    update_correspondent: "write",
    delete_correspondent: "destructive",
    list_document_types: "read",
    create_document_type: "write",
    update_document_type: "write",
    delete_document_type: "destructive",
    list_storage_paths: "read",
    create_storage_path: "write",
    update_storage_path: "write",
    delete_storage_path: "destructive",
    list_custom_fields: "read",
    create_custom_field: "write",
    update_custom_field: "write",
    delete_custom_field: "destructive",
    bulk_delete_objects: "destructive",
    set_document_custom_field: "write",
    remove_document_custom_field: "destructive",
    bulk_edit_documents: "write",
    bulk_reprocess_documents: "destructive",
    bulk_merge_documents: "destructive",
    bulk_rotate_documents: "destructive",
    split_document: "write",
    delete_document_pages: "destructive",
    list_trash: "read",
    restore_documents: "write",
    empty_trash: "destructive",
    list_active_tasks: "read",
    list_tasks: "read",
    get_task: "read",
    acknowledge_tasks: "write",
    get_paperless_info: "read",
    get_statistics: "read",
    get_system_status: "read",
    list_saved_views: "read",
    get_saved_view: "read",
    run_saved_view: "read",
    get_document_suggestions: "read",
    get_document_ai_suggestions: "read",
    list_share_links: "read",
    create_share_link: "destructive",
    delete_share_link: "destructive",
  },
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
