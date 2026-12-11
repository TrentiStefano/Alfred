import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KNOWN_SERVERS, suggestRisk } from "../index.ts";

interface RecordedTools {
  server: string;
  version: string;
  tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
}

/** The Tools dav-mcp 6.0.0 advertises, recorded from the pinned image in compose.example.yaml. */
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/dav-mcp-6.0.0-tools.json", import.meta.url), "utf8"),
) as RecordedTools;

describe("suggested Risk levels for the CalDAV MCP server (dav-mcp)", () => {
  it("suggests a level for every Tool the pinned server advertises, and none it does not", () => {
    const names = recorded.tools.map((tool) => tool.name).sort();
    expect(names.length).toBeGreaterThan(0);
    expect(Object.keys(KNOWN_SERVERS[recorded.server] ?? {}).sort()).toEqual(names);
  });

  it("reads for listing and searching, writes for creating, editing and completing, destructive only for deleting", () => {
    const level = (tool: string) => suggestRisk(recorded.server, tool, undefined);
    for (const tool of [
      "list_calendars",
      "list_events",
      "calendar_query",
      "freebusy_query",
      "list_todos",
      "todo_query",
    ]) {
      expect(level(tool), tool).toBe("read");
    }
    for (const tool of [
      "create_event",
      "update_event",
      "create_todo",
      "update_todo",
      "make_calendar",
    ]) {
      expect(level(tool), tool).toBe("write");
    }
    for (const tool of ["delete_event", "delete_todo", "delete_calendar"]) {
      expect(level(tool), tool).toBe("destructive");
    }
  });

  it("does not let the server's own hints loosen the table (its update Tools claim destructive)", () => {
    const update = recorded.tools.find((tool) => tool.name === "update_event");
    expect(update?.annotations?.destructiveHint).toBe(true);
    expect(suggestRisk(recorded.server, "update_event", update?.annotations)).toBe("write");
  });

  it("covers the raw-replace Tools like the other writes, and the contact Tools too", () => {
    expect(suggestRisk(recorded.server, "update_event_raw", undefined)).toBe("write");
    expect(suggestRisk(recorded.server, "update_todo_raw", undefined)).toBe("write");
    expect(suggestRisk(recorded.server, "delete_contact", undefined)).toBe("destructive");
    expect(suggestRisk(recorded.server, "list_contacts", undefined)).toBe("read");
  });
});
