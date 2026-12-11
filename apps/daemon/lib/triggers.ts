import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  TriggerEventSourceViewSchema,
  TriggerRunEventSchema,
  TriggerScheduleSchema,
  type TriggerCreateRequest,
  type TriggerEventSourceView,
  type TriggerRunEvent,
  type TriggerRun,
  type TriggerRunReason,
  type TriggerRunStatus,
  type TriggerSchedule,
} from "@alfred/protocol";

/** The Thread a Trigger's runs go to. */
export function triggerThreadId(triggerId: string): string {
  return `trigger:${triggerId}`;
}

/** Whether `threadId` is a Trigger's Thread. */
export function isTriggerThread(threadId: string): boolean {
  return threadId.startsWith("trigger:") && threadId.length > "trigger:".length;
}

/** A Trigger as the daemon keeps it. */
export interface StoredTrigger {
  id: string;
  profileId: string;
  name: string;
  agentId: string;
  instructions: string;
  /** Set for a scheduled Trigger; a Connector event Trigger has `event` instead. */
  schedule: TriggerSchedule | undefined;
  /** Set for a Connector event Trigger. */
  event: TriggerEventSourceView | undefined;
  /** Whether what the Connector already had is recorded as seen, so only newer items fire. */
  baselined: boolean;
  threadId: string;
  createdAt: number;
  updatedAt: number;
  /** The last due time the scheduler handled; the next one comes after it. */
  lastDueAt: number | undefined;
  /** A deleted Trigger never runs again, but its Thread stays readable. */
  deleted: boolean;
}

interface TriggerRow {
  id: string;
  profile_id: string;
  name: string;
  agent_id: string;
  instructions: string;
  schedule: string;
  created_at: number;
  updated_at: number;
  last_due_at: number | null;
  deleted: number;
  event: string | null;
  baselined: number;
}

interface RunRow {
  id: string;
  trigger_id: string;
  profile_id: string;
  reason: string;
  scheduled_for: number | null;
  started_at: number;
  finished_at: number | null;
  status: string;
  error: string | null;
  event: string | null;
}

/** A run as the daemon keeps it, with the Profile it belongs to. */
export interface StoredTriggerRun extends TriggerRun {
  profileId: string;
}

function toTrigger(row: TriggerRow): StoredTrigger {
  return {
    id: row.id,
    profileId: row.profile_id,
    name: row.name,
    agentId: row.agent_id,
    instructions: row.instructions,
    schedule:
      row.event === null ? TriggerScheduleSchema.parse(JSON.parse(row.schedule)) : undefined,
    event:
      row.event === null ? undefined : TriggerEventSourceViewSchema.parse(JSON.parse(row.event)),
    baselined: row.baselined === 1,
    threadId: triggerThreadId(row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDueAt: row.last_due_at ?? undefined,
    deleted: row.deleted === 1,
  };
}

function toRun(row: RunRow): StoredTriggerRun {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    profileId: row.profile_id,
    reason: row.reason as TriggerRunReason,
    ...(row.scheduled_for === null
      ? {}
      : { scheduledFor: new Date(row.scheduled_for).toISOString() }),
    startedAt: new Date(row.started_at).toISOString(),
    ...(row.finished_at === null ? {} : { finishedAt: new Date(row.finished_at).toISOString() }),
    status: row.status as TriggerRunStatus,
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.event === null ? {} : { event: TriggerRunEventSchema.parse(JSON.parse(row.event)) }),
  };
}

/**
 * Every Profile's Triggers and their runs, kept in the Profiles database. A Profile only ever
 * reaches its own: every read and change names the Profile.
 */
export function createTriggerStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS triggers (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
      name TEXT NOT NULL, agent_id TEXT NOT NULL, instructions TEXT NOT NULL,
      schedule TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      last_due_at INTEGER, deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS triggers_by_profile ON triggers(profile_id);
    CREATE TABLE IF NOT EXISTS trigger_runs (
      id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL REFERENCES triggers(id),
      profile_id TEXT NOT NULL REFERENCES profiles(id), reason TEXT NOT NULL,
      scheduled_for INTEGER, started_at INTEGER NOT NULL, finished_at INTEGER,
      status TEXT NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS trigger_runs_by_trigger ON trigger_runs(trigger_id, started_at);
  `);
  // Event sources came after the first release of these tables.
  const hasColumn = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
      (info) => info.name === column,
    );
  if (!hasColumn("triggers", "event")) {
    db.exec("ALTER TABLE triggers ADD COLUMN event TEXT");
    db.exec("ALTER TABLE triggers ADD COLUMN baselined INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn("trigger_runs", "event")) {
    db.exec("ALTER TABLE trigger_runs ADD COLUMN event TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS trigger_event_seen (
      trigger_id TEXT NOT NULL REFERENCES triggers(id), item_id TEXT NOT NULL,
      PRIMARY KEY (trigger_id, item_id)
    );
  `);
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of [...listeners]) listener();
  };

  function get(profileId: string, id: string): StoredTrigger | undefined {
    const row = db
      .prepare("SELECT * FROM triggers WHERE profile_id = ? AND id = ?")
      .get(profileId, id) as TriggerRow | undefined;
    return row === undefined ? undefined : toTrigger(row);
  }

  return {
    /** Add a Trigger; an event Trigger comes with its `event` source as it is shown. */
    create(
      profileId: string,
      request: TriggerCreateRequest,
      at: number,
      event?: TriggerEventSourceView,
    ): StoredTrigger {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO triggers (id, profile_id, name, agent_id, instructions, schedule, created_at, updated_at, event)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        profileId,
        request.name,
        request.agentId,
        request.instructions,
        // An event Trigger has no schedule; the column predates event sources.
        JSON.stringify(request.schedule ?? null),
        at,
        at,
        event === undefined ? null : JSON.stringify(event),
      );
      changed();
      return get(profileId, id) as StoredTrigger;
    },

    /** One of the Profile's Triggers, deleted ones included. */
    get,

    /** The Profile's Triggers that are not deleted, oldest first. */
    list(profileId: string): StoredTrigger[] {
      return (
        db
          .prepare(
            "SELECT * FROM triggers WHERE profile_id = ? AND deleted = 0 ORDER BY created_at, id",
          )
          .all(profileId) as unknown as TriggerRow[]
      ).map(toTrigger);
    },

    /** Every Profile's Triggers that may still run. */
    active(): StoredTrigger[] {
      return (
        db.prepare("SELECT * FROM triggers WHERE deleted = 0").all() as unknown as TriggerRow[]
      ).map(toTrigger);
    },

    /** The Profile's Trigger whose Thread is `threadId`, deleted ones included. */
    byThread(profileId: string, threadId: string): StoredTrigger | undefined {
      if (!isTriggerThread(threadId)) return undefined;
      return get(profileId, threadId.slice("trigger:".length));
    },

    /** Stop a Trigger for good; its Thread and runs stay. */
    remove(profileId: string, id: string, at: number): boolean {
      const removed =
        db
          .prepare(
            "UPDATE triggers SET deleted = 1, updated_at = ? WHERE profile_id = ? AND id = ? AND deleted = 0",
          )
          .run(at, profileId, id).changes === 1;
      if (removed) changed();
      return removed;
    },

    /** Record that the scheduler handled the due time `dueAt`. */
    markDue(id: string, dueAt: number): void {
      db.prepare("UPDATE triggers SET last_due_at = ? WHERE id = ?").run(dueAt, id);
    },

    startRun(
      trigger: StoredTrigger,
      reason: TriggerRunReason,
      at: number,
      scheduledFor?: number,
      event?: TriggerRunEvent,
    ): StoredTriggerRun {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO trigger_runs (id, trigger_id, profile_id, reason, scheduled_for, started_at, status, event)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      ).run(
        id,
        trigger.id,
        trigger.profileId,
        reason,
        scheduledFor ?? null,
        at,
        event === undefined ? null : JSON.stringify(event),
      );
      changed();
      return this.run(id) as StoredTriggerRun;
    },

    /** The ids of the items an event Trigger already saw. */
    seenItems(triggerId: string): Set<string> {
      return new Set(
        (
          db
            .prepare("SELECT item_id FROM trigger_event_seen WHERE trigger_id = ?")
            .all(triggerId) as { item_id: string }[]
        ).map((row) => row.item_id),
      );
    },

    markSeen(triggerId: string, itemIds: readonly string[]): void {
      const insert = db.prepare(
        "INSERT OR IGNORE INTO trigger_event_seen (trigger_id, item_id) VALUES (?, ?)",
      );
      for (const itemId of itemIds) insert.run(triggerId, itemId);
    },

    /** Record that what the Connector already had is seen. */
    markBaselined(triggerId: string): void {
      db.prepare("UPDATE triggers SET baselined = 1 WHERE id = ?").run(triggerId);
    },

    finishRun(id: string, status: "done" | "failed", at: number, error?: string): void {
      db.prepare(
        "UPDATE trigger_runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = 'running'",
      ).run(status, at, error ?? null, id);
      changed();
    },

    run(id: string): StoredTriggerRun | undefined {
      const row = db.prepare("SELECT * FROM trigger_runs WHERE id = ?").get(id) as
        RunRow | undefined;
      return row === undefined ? undefined : toRun(row);
    },

    /** A Trigger's runs, newest first. */
    runs(triggerId: string): StoredTriggerRun[] {
      return (
        db
          .prepare(
            "SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY started_at DESC, rowid DESC",
          )
          .all(triggerId) as unknown as RunRow[]
      ).map(toRun);
    },

    /** Runs still going, such as when the daemon stopped during them. */
    unfinishedRuns(): StoredTriggerRun[] {
      return (
        db
          .prepare("SELECT * FROM trigger_runs WHERE status = 'running'")
          .all() as unknown as RunRow[]
      ).map(toRun);
    },

    /** Hear every change to the Triggers or their runs; returns a function that stops listening. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type TriggerStore = ReturnType<typeof createTriggerStore>;
