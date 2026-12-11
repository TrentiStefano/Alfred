import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KNOWN_SERVERS, suggestRisk } from "../index.ts";

interface RecordedTools {
  server: string;
  version: string;
  tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
}

/** The Tools paperless-mcp 0.1.1 advertises, recorded from the image built by docker/paperless-mcp. */
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/paperless-mcp-0.1.1-tools.json", import.meta.url), "utf8"),
) as RecordedTools;

describe("suggested Risk levels for the Paperless MCP server (paperless-mcp)", () => {
  const level = (tool: string) => suggestRisk(recorded.server, tool, undefined);

  it("suggests a level for every Tool the pinned server advertises, and none it does not", () => {
    const names = recorded.tools.map((tool) => tool.name).sort();
    expect(names.length).toBe(64);
    expect(Object.keys(KNOWN_SERVERS[recorded.server] ?? {}).sort()).toEqual(names);
  });

  it("reads for searching, listing and getting", () => {
    for (const tool of [
      "search_documents",
      "get_document",
      "get_document_content",
      "download_document",
      "list_tags",
      "list_trash",
      "run_saved_view",
      "get_statistics",
    ]) {
      expect(level(tool), tool).toBe("read");
    }
  });

  it("writes for creating, editing, tagging and uploading", () => {
    for (const tool of [
      "upload_document",
      "update_document",
      "add_document_note",
      "create_tag",
      "update_correspondent",
      "bulk_edit_documents",
      "set_document_custom_field",
      "restore_documents",
    ]) {
      expect(level(tool), tool).toBe("write");
    }
  });

  it("destructive for deleting, and for anything that rewrites files or exposes a document", () => {
    for (const tool of [
      "delete_document",
      "delete_tag",
      "bulk_delete_objects",
      "empty_trash",
      "remove_document_custom_field",
      "delete_document_pages",
      "bulk_merge_documents",
      "bulk_rotate_documents",
      "create_share_link",
    ]) {
      expect(level(tool), tool).toBe("destructive");
    }
  });

  it("does not let the server's own hints loosen the table (its update Tools claim destructive)", () => {
    const update = recorded.tools.find((tool) => tool.name === "update_document");
    expect(update?.annotations?.destructiveHint).toBe(true);
    expect(suggestRisk(recorded.server, "update_document", update?.annotations)).toBe("write");
  });
});
