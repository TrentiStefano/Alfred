import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FollowUp } from "@alfred/protocol";

export type FollowUpStatus = "pending" | "running" | "done" | "failed" | "cancelled";

/** A Follow-up as the daemon keeps it, with its Profile and status. */
export interface StoredFollowUp extends FollowUp {
  profileId: string;
  dueAtMs: number;
  status: FollowUpStatus;
  error?: string;
}

interface FollowUpRow {
  id: string;
  profile_id: string;
  agent_id: string;
  thread_id: string;
  due_at: number;
  note: string;
  created_at: number;
  status: FollowUpStatus;
  error: string | null;
}

function toFollowUp(row: FollowUpRow): StoredFollowUp {
  return {
    id: row.id,
    profileId: row.profile_id,
    agentId: row.agent_id,
    threadId: row.thread_id,
    dueAtMs: row.due_at,
    dueAt: new Date(row.due_at).toISOString(),
    note: row.note,
    createdAt: new Date(row.created_at).toISOString(),
    status: row.status,
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export function publicFollowUp(followUp: StoredFollowUp): FollowUp {
  return {
    id: followUp.id,
    threadId: followUp.threadId,
    agentId: followUp.agentId,
    dueAt: followUp.dueAt,
    note: followUp.note,
    createdAt: followUp.createdAt,
  };
}

export type FollowUpListener = (change: { profileId: string; threadId: string }) => void;

/**
 * Every Profile's scheduled one-time Follow-ups, kept in the Profiles database so they survive a
 * restart. A Profile only ever sees and cancels its own.
 */
export function createFollowUpStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS follow_ups (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      agent_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      due_at INTEGER NOT NULL,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS follow_ups_by_profile_thread
      ON follow_ups(profile_id, thread_id, status, due_at);
    CREATE INDEX IF NOT EXISTS follow_ups_due ON follow_ups(status, due_at);
  `);

  const listeners = new Set<FollowUpListener>();
  const changed = (profileId: string, threadId: string) => {
    for (const listener of [...listeners]) listener({ profileId, threadId });
  };

  function get(id: string): StoredFollowUp | undefined {
    const row = db.prepare("SELECT * FROM follow_ups WHERE id = ?").get(id) as
      FollowUpRow | undefined;
    return row === undefined ? undefined : toFollowUp(row);
  }

  return {
    schedule(input: {
      profileId: string;
      agentId: string;
      threadId: string;
      dueAt: number;
      note: string;
      at: number;
    }): StoredFollowUp {
      const id = randomUUID();
      db.prepare(
        `INSERT INTO follow_ups (id, profile_id, agent_id, thread_id, due_at, note, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      ).run(
        id,
        input.profileId,
        input.agentId,
        input.threadId,
        input.dueAt,
        input.note.trim(),
        input.at,
      );
      changed(input.profileId, input.threadId);
      return get(id) as StoredFollowUp;
    },

    /** Pending Follow-ups for `profileId` (optionally in `threadId`), soonest first. */
    pending(profileId: string, threadId?: string): StoredFollowUp[] {
      const rows = (threadId === undefined
        ? db
            .prepare(
              "SELECT * FROM follow_ups WHERE profile_id = ? AND status = 'pending' ORDER BY due_at ASC, id ASC",
            )
            .all(profileId)
        : db
            .prepare(
              "SELECT * FROM follow_ups WHERE profile_id = ? AND thread_id = ? AND status = 'pending' ORDER BY due_at ASC, id ASC",
            )
            .all(profileId, threadId)) as unknown as FollowUpRow[];
      return rows.map(toFollowUp);
    },

    /** Every pending Follow-up due at or before `now`, soonest first. */
    due(now: number): StoredFollowUp[] {
      return (
        db
          .prepare(
            "SELECT * FROM follow_ups WHERE status = 'pending' AND due_at <= ? ORDER BY due_at ASC, id ASC",
          )
          .all(now) as unknown as FollowUpRow[]
      ).map(toFollowUp);
    },

    /** When the next pending Follow-up is due, in epoch milliseconds. */
    nextDue(): number | undefined {
      const row = db
        .prepare("SELECT MIN(due_at) AS next FROM follow_ups WHERE status = 'pending'")
        .get() as { next: number | null } | undefined;
      return row?.next ?? undefined;
    },

    /** Claims a pending Follow-up to run; returns `false` if it was already claimed or cancelled. */
    markRunning(id: string): boolean {
      const existing = get(id);
      if (existing === undefined) return false;
      const updated = db
        .prepare("UPDATE follow_ups SET status = 'running' WHERE id = ? AND status = 'pending'")
        .run(id);
      if (updated.changes !== 1) return false;
      changed(existing.profileId, existing.threadId);
      return true;
    },

    finish(id: string, status: "done" | "failed", error?: string): void {
      const existing = get(id);
      if (existing === undefined) return;
      db.prepare(
        "UPDATE follow_ups SET status = ?, error = ? WHERE id = ? AND status = 'running'",
      ).run(status, error ?? null, id);
      changed(existing.profileId, existing.threadId);
    },

    /** Follow-ups still running when the daemon stopped, to rejoin on start. */
    unfinished(): StoredFollowUp[] {
      return (
        db
          .prepare("SELECT * FROM follow_ups WHERE status = 'running'")
          .all() as unknown as FollowUpRow[]
      ).map(toFollowUp);
    },

    /** Cancels a pending Follow-up belonging to `profileId`. Returns `undefined` if not found. */
    cancel(profileId: string, id: string): StoredFollowUp | undefined {
      const existing = get(id);
      if (existing?.profileId !== profileId || existing.status !== "pending") return undefined;
      const updated = db
        .prepare(
          "UPDATE follow_ups SET status = 'cancelled' WHERE id = ? AND profile_id = ? AND status = 'pending'",
        )
        .run(id, profileId);
      if (updated.changes !== 1) return undefined;
      changed(existing.profileId, existing.threadId);
      return get(id);
    },

    /** Hear every change to any Profile's Follow-ups; returns `stop`. */
    onChange(listener: FollowUpListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type FollowUpStore = ReturnType<typeof createFollowUpStore>;
