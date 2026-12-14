import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  TriggerNotifySchema,
  TriggerScheduleSchema,
  type TriggerCreateRequest,
  type TriggerUpdateRequest,
  type TriggerNotify,
  TriggerEventSourceViewSchema,
  TriggerAlfredEventViewSchema,
  TRIGGER_LIMIT_PER_PROFILE,
  type TriggerAlfredEvent,
  type TriggerAlfredEventView,
  TriggerRunEventSchema,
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

/** Why a Trigger could not be added: the Profile already has as many as it may. */
export class TriggerLimitError extends Error {
  readonly code = "trigger_limit";

  constructor() {
    super(
      `You can have at most ${String(TRIGGER_LIMIT_PER_PROFILE)} Triggers. Delete one before adding another.`,
    );
    this.name = "TriggerLimitError";
  }
}

/** The words for an Alfred event source. */
export function alfredEventView(event: TriggerAlfredEvent): TriggerAlfredEventView {
  const what = { any: "", photos: " (photos)", pdfs: " (PDFs)" }[event.filter];
  return { ...event, label: `New Attachment${what}` };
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
  /** Set for an Alfred event Trigger, such as "New Attachment". */
  alfredEvent: TriggerAlfredEventView | undefined;
  /** Why the Trigger paused itself, when it did. */
  pausedReason: string | undefined;
  /** Whether calls to the Trigger's webhook URL run it; its token is in the SecretStore. */
  webhook: boolean;
  /** Whether what the Connector already had is recorded as seen, so only newer items fire. */
  baselined: boolean;
  /** Whether each finished run also posts a Trigger card in the Main Agent Thread. */
  postInMainChat: boolean;
  threadId: string;
  notify: TriggerNotify;
  showContent: boolean;
  createdAt: number;
  updatedAt: number;
  /** The last due time the scheduler handled; the next one comes after it. */
  lastDueAt: number | undefined;
  /** A paused Trigger never runs until it is resumed. */
  paused: boolean;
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
  post_in_main_chat: number;
  created_at: number;
  updated_at: number;
  last_due_at: number | null;
  deleted: number;
  paused: number;
  notify: string | null;
  show_content: number | null;
  event: string | null;
  baselined: number;
  alfred_event: string | null;
  paused_reason: string | null;
  webhook: number;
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
      row.event === null && row.alfred_event === null && row.webhook !== 1
        ? TriggerScheduleSchema.parse(JSON.parse(row.schedule))
        : undefined,
    alfredEvent:
      row.alfred_event === null
        ? undefined
        : TriggerAlfredEventViewSchema.parse(JSON.parse(row.alfred_event)),
    pausedReason: row.paused_reason ?? undefined,
    webhook: row.webhook === 1,
    event:
      row.event === null ? undefined : TriggerEventSourceViewSchema.parse(JSON.parse(row.event)),
    baselined: row.baselined === 1,
    postInMainChat: row.post_in_main_chat === 1,
    threadId: triggerThreadId(row.id),
    notify: TriggerNotifySchema.catch("always").parse(row.notify),
    showContent: row.show_content === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDueAt: row.last_due_at ?? undefined,
    paused: row.paused === 1,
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
      schedule TEXT NOT NULL, post_in_main_chat INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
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
  // Added after the first Triggers shipped: a database from before has these columns.
  const columns = (db.prepare("PRAGMA table_info(triggers)").all() as { name: string }[]).map(
    (column) => column.name,
  );
  if (!columns.includes("paused")) {
    db.exec("ALTER TABLE triggers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.includes("notify")) {
    db.exec("ALTER TABLE triggers ADD COLUMN notify TEXT NOT NULL DEFAULT 'always'");
  }
  if (!columns.includes("post_in_main_chat")) {
    db.exec("ALTER TABLE triggers ADD COLUMN post_in_main_chat INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.includes("show_content")) {
    db.exec("ALTER TABLE triggers ADD COLUMN show_content INTEGER NOT NULL DEFAULT 0");
  }
  // Event sources came after the first release of these tables.
  const hasColumn = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
      (info) => info.name === column,
    );
  if (!hasColumn("triggers", "event")) {
    db.exec("ALTER TABLE triggers ADD COLUMN event TEXT");
    db.exec("ALTER TABLE triggers ADD COLUMN baselined INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn("triggers", "webhook")) {
    db.exec("ALTER TABLE triggers ADD COLUMN webhook INTEGER NOT NULL DEFAULT 0");
  }
  if (!hasColumn("trigger_runs", "event")) {
    db.exec("ALTER TABLE trigger_runs ADD COLUMN event TEXT");
  }
  if (!hasColumn("triggers", "alfred_event")) {
    db.exec("ALTER TABLE triggers ADD COLUMN alfred_event TEXT");
  }
  if (!hasColumn("triggers", "paused_reason")) {
    db.exec("ALTER TABLE triggers ADD COLUMN paused_reason TEXT");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS trigger_event_seen (
      trigger_id TEXT NOT NULL REFERENCES triggers(id), item_id TEXT NOT NULL,
      PRIMARY KEY (trigger_id, item_id)
    );
  `);
  // What the Agent said with `notify` during a run: at most one per run, the last call.
  db.exec(`
    CREATE TABLE IF NOT EXISTS trigger_notices (
      run_id TEXT PRIMARY KEY REFERENCES trigger_runs(id), title TEXT NOT NULL, text TEXT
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
    /**
     * Add a Trigger; an event Trigger comes with its `event` source as it is shown. Throws
     * {@link TriggerLimitError} when the Profile has as many Triggers as it may.
     */
    create(
      profileId: string,
      request: TriggerCreateRequest,
      at: number,
      event?: TriggerEventSourceView,
    ): StoredTrigger {
      if (this.list(profileId).length >= TRIGGER_LIMIT_PER_PROFILE) throw new TriggerLimitError();
      const id = randomUUID();
      db.prepare(
        `INSERT INTO triggers (id, profile_id, name, agent_id, instructions, schedule, created_at, updated_at, notify, show_content, event, post_in_main_chat, alfred_event, webhook)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        request.notify ?? "always",
        request.showContent === true ? 1 : 0,
        event === undefined ? null : JSON.stringify(event),
        request.postInMainChat === true ? 1 : 0,
        request.alfredEvent === undefined
          ? null
          : JSON.stringify(alfredEventView(request.alfredEvent)),
        request.webhook === undefined ? 0 : 1,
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

    /** Every Profile's Triggers that may still run: not deleted and not paused. */
    active(): StoredTrigger[] {
      return (
        db
          .prepare("SELECT * FROM triggers WHERE deleted = 0 AND paused = 0")
          .all() as unknown as TriggerRow[]
      ).map(toTrigger);
    },

    /**
     * Change a Trigger's fields. Whatever the change, the next run is planned from `at`, so a time
     * that came and went while it was paused or being edited never runs afterwards.
     */
    update(
      profileId: string,
      id: string,
      changes: TriggerUpdateRequest,
      at: number,
    ): StoredTrigger | undefined {
      const current = get(profileId, id);
      if (current === undefined || current.deleted) return undefined;
      const next = {
        name: changes.name ?? current.name,
        agentId: changes.agentId ?? current.agentId,
        instructions: changes.instructions ?? current.instructions,
        schedule: changes.schedule ?? current.schedule,
        paused: changes.paused ?? current.paused,
        notify: changes.notify ?? current.notify,
        showContent: changes.showContent ?? current.showContent,
        postInMainChat: changes.postInMainChat ?? current.postInMainChat,
      };
      const replanned =
        changes.schedule !== undefined || (current.paused && changes.paused === false);
      db.prepare(
        `UPDATE triggers SET name = ?, agent_id = ?, instructions = ?, schedule = ?, paused = ?,
           notify = ?, show_content = ?, post_in_main_chat = ?, updated_at = ?, last_due_at = ?, paused_reason = ? WHERE profile_id = ? AND id = ?`,
      ).run(
        next.name,
        next.agentId,
        next.instructions,
        JSON.stringify(next.schedule ?? null),
        next.paused ? 1 : 0,
        next.notify,
        next.showContent ? 1 : 0,
        next.postInMainChat ? 1 : 0,
        at,
        replanned ? at : (current.lastDueAt ?? null),
        // A Profile who pauses clears an earlier reason; resuming clears it too.
        next.paused && current.paused ? (current.pausedReason ?? null) : null,
        profileId,
        id,
      );
      changed();
      return get(profileId, id);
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

    /** Pause a Trigger for a reason of its own, such as running too often; `false` if it was paused. */
    pauseWithReason(profileId: string, id: string, reason: string, at: number): boolean {
      const paused =
        db
          .prepare(
            "UPDATE triggers SET paused = 1, paused_reason = ?, updated_at = ? WHERE profile_id = ? AND id = ? AND deleted = 0 AND paused = 0",
          )
          .run(reason, at, profileId, id).changes === 1;
      if (paused) changed();
      return paused;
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

    /**
     * Record a due time that did not run: `missed` waits for the Profile's answer, `skipped` is
     * final (`error` says why).
     */
    recordUnrun(
      trigger: StoredTrigger,
      status: "missed" | "skipped",
      at: number,
      scheduledFor: number,
      reason?: string,
    ): StoredTriggerRun {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO trigger_runs (id, trigger_id, profile_id, reason, scheduled_for, started_at, finished_at, status, error)
         VALUES (?, ?, ?, 'scheduled', ?, ?, ?, ?, ?)`,
      ).run(
        id,
        trigger.id,
        trigger.profileId,
        scheduledFor,
        at,
        status === "skipped" ? at : null,
        status,
        reason ?? null,
      );
      changed();
      return this.run(id) as StoredTriggerRun;
    },

    /** Whether a run of the Trigger is still going (running or waiting for an Approval). */
    hasUnfinishedRun(triggerId: string): boolean {
      return (
        db
          .prepare(
            "SELECT 1 FROM trigger_runs WHERE trigger_id = ? AND status IN ('running', 'waiting_approval') LIMIT 1",
          )
          .get(triggerId) !== undefined
      );
    },

    /** The Trigger's missed runs still waiting for an answer. */
    missedRuns(triggerId: string): StoredTriggerRun[] {
      return (
        db
          .prepare("SELECT * FROM trigger_runs WHERE trigger_id = ? AND status = 'missed'")
          .all(triggerId) as unknown as RunRow[]
      ).map(toRun);
    },

    /** Answer a missed run with "Skip"; `false` when it was not waiting any more. */
    skipMissed(id: string, at: number): boolean {
      const done =
        db
          .prepare(
            "UPDATE trigger_runs SET status = 'skipped', finished_at = ? WHERE id = ? AND status = 'missed'",
          )
          .run(at, id).changes === 1;
      if (done) changed();
      return done;
    },

    /** Answer a missed run with "Run now": it becomes a manual run starting at `at`. */
    takeMissed(id: string, at: number): StoredTriggerRun | undefined {
      const done =
        db
          .prepare(
            "UPDATE trigger_runs SET status = 'running', reason = 'manual', started_at = ? WHERE id = ? AND status = 'missed'",
          )
          .run(at, id).changes === 1;
      if (!done) return undefined;
      changed();
      return this.run(id);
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

    /** End a run still going; `false` when it had ended already. */
    finishRun(id: string, status: "done" | "failed", at: number, error?: string): boolean {
      const ended =
        db
          .prepare(
            "UPDATE trigger_runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status IN ('running', 'waiting_approval')",
          )
          .run(status, at, error ?? null, id).changes === 1;
      changed();
      return ended;
    },

    /**
     * Note what the Agent's `notify` said in the Trigger's run now going; `false` when the
     * Profile has no such Trigger Thread or nothing is running in it.
     */
    recordNotice(profileId: string, threadId: string, title: string, text?: string): boolean {
      const trigger = this.byThread(profileId, threadId);
      // A skipped or missed record can be newer than the run going, so look for the running one.
      const running =
        trigger === undefined
          ? undefined
          : this.runs(trigger.id).find((candidate) => candidate.status === "running");
      if (running === undefined) return false;
      db.prepare(
        "INSERT OR REPLACE INTO trigger_notices (run_id, title, text) VALUES (?, ?, ?)",
      ).run(running.id, title, text ?? null);
      return true;
    },

    /** What the Agent's `notify` said during a run, if it was called. */
    noticeOf(runId: string): { title: string; text?: string } | undefined {
      const row = db
        .prepare("SELECT title, text FROM trigger_notices WHERE run_id = ?")
        .get(runId) as { title: string; text: string | null } | undefined;
      if (row === undefined) return undefined;
      return { title: row.title, ...(row.text === null ? {} : { text: row.text }) };
    },

    setRunStatus(triggerId: string, status: "running" | "waiting_approval"): void {
      const updated = db
        .prepare(
          "UPDATE trigger_runs SET status = ? WHERE trigger_id = ? AND status IN ('running', 'waiting_approval') AND status != ?",
        )
        .run(status, triggerId, status);
      if (updated.changes > 0) changed();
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
          .prepare("SELECT * FROM trigger_runs WHERE status IN ('running', 'waiting_approval')")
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
