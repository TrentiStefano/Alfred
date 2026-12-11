const MINUTE = 60_000;

/** One thing a Connector event found, such as a calendar event or a to-do. */
export interface PolledItem {
  /** Stable for the same thing at the same time, so it is seen once. */
  id: string;
  title: string;
  /** When it starts or is due, in milliseconds. */
  at: number;
  detail?: string;
}

/** How many minutes a named event takes, when it does. */
export interface MinutesRange {
  default: number;
  min: number;
  max: number;
}

/** How a polled named event asks its Connector and tells which items fire now. */
export interface PollRecipe {
  /** The Connector server's read Tool to call (its own name, without the Connector id). */
  tool: string;
  arguments(window: {
    now: number;
    minutes: number | undefined;
    /** The name the Trigger was set up with, for an event that asks for one. */
    parameter: string | undefined;
    intervalMs: number;
  }): Record<string, unknown>;
  parse(text: string, parameter?: string): PolledItem[];
  /** Whether the item's moment has come, given the minutes the Trigger was set up with. */
  fires(item: PolledItem, now: number, minutes: number | undefined): boolean;
}

/** One event a Profile can pick for a Connector, by name. */
export interface NamedEvent {
  key: string;
  /** The name with the minutes filled in, when it takes them. */
  label(minutes: number | undefined, parameter?: string): string;
  /** The name for the form, with "N" where the minutes go. */
  name: string;
  minutes?: MinutesRange;
  /** Set when the event asks for a name, such as a tag; `label` words the form's field. */
  parameter?: { label: string };
  /**
   * `poll` events are asked of the Connector on an interval. `stream` events are pushed by an
   * event source that holds a connection open.
   */
  source: "poll" | "stream";
  poll?: PollRecipe;
}

/** Named events by the server's announced name, like the suggested Risk levels table. */
export type NamedEvents = Readonly<Record<string, readonly NamedEvent[]>>;

const COMPLETED = new Set(["COMPLETED", "CANCELLED", "DONE"]);

/** An ISO time, or an iCalendar basic one (`20260302T094500Z`), in milliseconds. */
function timeOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const basic = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?Z?$/.exec(value.trim());
  if (basic !== null) {
    const [, year, month, day, hour, minute, second] = basic;
    return Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour ?? 0),
      Number(minute ?? 0),
      Number(second ?? 0),
    );
  }
  // A time without an offset is taken as UTC, so the result never depends on the host's zone.
  const text = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(value.trim()) ? `${value.trim()}Z` : value;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The records in a server's answer: a JSON array, or an object holding one. */
function recordsOf(answer: string): Record<string, unknown>[] {
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    return [];
  }
  const isRecord = (candidate: unknown): candidate is Record<string, unknown> =>
    typeof candidate === "object" && candidate !== null && !Array.isArray(candidate);
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of ["events", "todos", "items", "results", "data"]) {
    const inner = value[key];
    if (Array.isArray(inner)) return inner.filter(isRecord);
  }
  return [];
}

function firstOf(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (record[key] !== undefined) return record[key];
  return undefined;
}

/** Calendar events from a CalDAV server's answer; an item with no start time is left out. */
export function parseCalendarEvents(answer: string): PolledItem[] {
  return recordsOf(answer).flatMap((record) => {
    const at = timeOf(firstOf(record, ["start", "dtstart", "start_date", "startDate"]));
    if (at === undefined) return [];
    const uid = text(firstOf(record, ["uid", "id", "url"])) ?? "event";
    const detail = text(firstOf(record, ["location", "description"]));
    return [
      {
        id: `${uid}@${String(at)}`,
        title: text(firstOf(record, ["summary", "title", "name"])) ?? "Untitled event",
        at,
        ...(detail === undefined ? {} : { detail }),
      },
    ];
  });
}

/** To-dos that are not completed and have a due time, from a CalDAV server's answer. */
export function parseTodos(answer: string): PolledItem[] {
  return recordsOf(answer).flatMap((record) => {
    const status = text(record.status)?.toUpperCase();
    if (record.completed === true || (status !== undefined && COMPLETED.has(status))) return [];
    const at = timeOf(firstOf(record, ["due", "dtdue", "due_date", "dueDate"]));
    if (at === undefined) return [];
    const uid = text(firstOf(record, ["uid", "id", "url"])) ?? "todo";
    const detail = text(firstOf(record, ["description"]));
    return [
      {
        id: `${uid}@${String(at)}`,
        title: text(firstOf(record, ["summary", "title", "name"])) ?? "Untitled to-do",
        at,
        ...(detail === undefined ? {} : { detail }),
      },
    ];
  });
}

const EVENT_STARTS: NamedEvent = {
  key: "event-starts",
  name: "Event starts in N minutes",
  label: (minutes) => `Event starts in ${String(minutes ?? 15)} minutes`,
  minutes: { default: 15, min: 1, max: 1440 },
  source: "poll",
  poll: {
    tool: "list_events",
    arguments: ({ now, minutes, intervalMs }) => ({
      time_range_start: new Date(now).toISOString(),
      time_range_end: new Date(now + (minutes ?? 15) * MINUTE + intervalMs + MINUTE).toISOString(),
    }),
    parse: parseCalendarEvents,
    // Once the lead time is reached and until the event starts: later is too late to prepare.
    fires: (item, now, minutes) => item.at - (minutes ?? 15) * MINUTE <= now && now < item.at,
  },
};

const TODO_DUE: NamedEvent = {
  key: "todo-due",
  name: "To-do due",
  label: () => "To-do due",
  source: "poll",
  poll: {
    tool: "list_todos",
    arguments: () => ({}),
    parse: parseTodos,
    fires: (item, now) => item.at <= now,
  },
};

/** How many documents one look at Paperless asks for, newest first. */
const PAPERLESS_PAGE = 50;

/**
 * Documents from a Paperless MCP server's answer. A document is seen once, by its id. With `tag`,
 * a record that lists its tags by name is kept only if the name is among them (the server is
 * asked to filter too; this guards a server that ignores it).
 */
export function parsePaperlessDocuments(answer: string, tag?: string): PolledItem[] {
  return recordsOf(answer).flatMap((record) => {
    const id = firstOf(record, ["id", "pk"]);
    if (typeof id !== "number" && typeof id !== "string") return [];
    const tags: unknown[] = Array.isArray(record.tags) ? record.tags : [];
    const names = tags.filter((entry): entry is string => typeof entry === "string");
    const byName = tags.length > 0 && names.length === tags.length;
    if (
      tag !== undefined &&
      byName &&
      !names.some((name) => name.toLowerCase() === tag.toLowerCase())
    ) {
      return [];
    }
    const at = timeOf(firstOf(record, ["added", "created", "created_date"])) ?? 0;
    const detail = text(firstOf(record, ["correspondent_name", "correspondent"]));
    return [
      {
        id: `document-${String(id)}`,
        title:
          text(firstOf(record, ["title", "original_file_name", "name"])) ??
          `Document ${String(id)}`,
        at,
        ...(detail === undefined ? {} : { detail }),
      },
    ];
  });
}

const NEW_DOCUMENT: NamedEvent = {
  key: "new-document",
  name: "New document",
  label: () => "New document",
  source: "poll",
  poll: {
    tool: "search_documents",
    arguments: () => ({ query: "", ordering: "-added", page_size: PAPERLESS_PAGE }),
    parse: (answer) => parsePaperlessDocuments(answer),
    fires: () => true,
  },
};

const DOCUMENT_TAGGED: NamedEvent = {
  key: "document-tagged",
  name: "Document tagged X",
  label: (_minutes, parameter) => `Document tagged ${parameter ?? "X"}`,
  parameter: { label: "Tag name" },
  source: "poll",
  poll: {
    tool: "search_documents",
    arguments: ({ parameter }) => ({
      query: "",
      tags: parameter === undefined ? [] : [parameter],
      ordering: "-added",
      page_size: PAPERLESS_PAGE,
    }),
    parse: parsePaperlessDocuments,
    fires: () => true,
  },
};

/**
 * The named events of the servers Alfred knows, by the name each announces when connecting (like
 * `KNOWN_SERVERS` for suggested Risk levels). A new Connector adds rows, not code paths.
 */
export const NAMED_EVENTS: NamedEvents = {
  "dav-mcp": [EVENT_STARTS, TODO_DUE],
  "paperless-mcp": [NEW_DOCUMENT, DOCUMENT_TAGGED],
};
