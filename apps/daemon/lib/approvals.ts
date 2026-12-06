import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Approval,
  ApprovalDecision,
  ApprovalRisk,
  ApprovalStatus,
  ProtocolErrorCode,
} from "@alfred/protocol";

/** An unanswered Approval expires after this long (#62 enforces it). */
export const APPROVAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function canonical(value: Json): Json {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key] as Json)]),
    );
  }
  return value;
}

/**
 * Identifies one Tool call across its gate's reruns. Each Profile has its own Harness, so task ids
 * repeat between Profiles and the key includes the Profile.
 */
export function callKeyOf(profileId: string, taskId: unknown, callId: string): string {
  return `${profileId}:${String(taskId)}:${callId}`;
}

/** What the Profile is shown for a call: the Tool and its label, the arguments and the Risk level. */
export interface ShownCall {
  tool: string;
  toolLabel: string;
  risk: ApprovalRisk;
  arguments: Record<string, Json>;
}

/** SHA-256 of what the Profile is shown, ignoring the order of argument keys. */
export function approvalDigest(shown: ShownCall): string {
  const value = canonical({
    arguments: shown.arguments,
    risk: shown.risk,
    tool: shown.tool,
    toolLabel: shown.toolLabel,
  });
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface ParkedCall extends ShownCall {
  callKey: string;
  taskId: number;
  profileId: string;
  agentName: string;
  threadId: string;
}

/** An Approval a Profile just answered, and the parked task to wake. */
export interface ClaimedAnswer {
  approval: Approval;
  taskId: number;
}

type RefusalCode = Extract<ProtocolErrorCode, `approval_${string}`>;

/** Why an answer was not accepted, mapped onto the protocol's error codes. */
export class ApprovalRefusal extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode) {
    super(
      code === "approval_mismatch"
        ? "This Approval no longer matches the call that is waiting."
        : "This Approval is not waiting for you.",
    );
    this.code = code;
  }
}

interface Row {
  id: string;
  profile_id: string;
  task_id: number;
  agent_name: string;
  thread_id: string;
  tool: string;
  tool_label: string;
  risk: ApprovalRisk;
  arguments: string;
  digest: string;
  status: ApprovalStatus;
  note: string | null;
  created_at: string;
  expires_at: string;
}

function toApproval(row: Row): Approval {
  return {
    id: row.id,
    agentName: row.agent_name,
    threadId: row.thread_id,
    tool: row.tool,
    toolLabel: row.tool_label,
    risk: row.risk,
    arguments: JSON.parse(row.arguments) as Record<string, Json>,
    digest: row.digest,
    status: row.status,
    ...(row.note !== null ? { note: row.note } : {}),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Durable Approval records, kept in the Profiles database beside the Profiles they belong to. The
 * record is the source of truth for an answer: a parked call's gate obeys it when it wakes.
 */
export function createApprovalStore(db: DatabaseSync, now: () => number = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      call_key TEXT NOT NULL UNIQUE,
      profile_id TEXT NOT NULL,
      task_id INTEGER NOT NULL,
      agent_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      tool_label TEXT NOT NULL,
      risk TEXT NOT NULL CHECK (risk IN ('write', 'destructive')),
      arguments TEXT NOT NULL,
      digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
      note TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_waiting ON approvals (profile_id, thread_id, status);
  `);

  const byId = (id: string) =>
    db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;

  return {
    /**
     * The Approval for a parked call, created on the first run of its gate. Reruns after a wake or a
     * restart find the same record, so a call gets exactly one Approval.
     */
    park(call: ParkedCall): { approval: Approval; created: boolean } {
      const created = now();
      const inserted = db
        .prepare(
          `INSERT OR IGNORE INTO approvals
             (id, call_key, profile_id, task_id, agent_name, thread_id, tool, tool_label, risk,
              arguments, digest, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          `apv-${randomUUID()}`,
          call.callKey,
          call.profileId,
          call.taskId,
          call.agentName,
          call.threadId,
          call.tool,
          call.toolLabel,
          call.risk,
          JSON.stringify(call.arguments),
          approvalDigest(call),
          new Date(created).toISOString(),
          new Date(created + APPROVAL_LIFETIME_MS).toISOString(),
        );
      const row = db
        .prepare("SELECT * FROM approvals WHERE call_key = ?")
        .get(call.callKey) as unknown as Row;
      return { approval: toApproval(row), created: inserted.changes > 0 };
    },

    /** Pending Approvals a Profile's Thread is waiting for, oldest first. */
    waiting(profileId: string, threadId: string): Approval[] {
      const rows = db
        .prepare(
          "SELECT * FROM approvals WHERE profile_id = ? AND thread_id = ? AND status = 'pending' ORDER BY created_at, id",
        )
        .all(profileId, threadId) as unknown as Row[];
      return rows.map(toApproval);
    },

    /**
     * Record `profileId`'s answer, once. Only a pending Approval of that Profile, answered with the
     * digest it was shown, is accepted; the first answer wins atomically and later ones are refused.
     */
    claim(
      profileId: string,
      answer: { approvalId: string; digest: string; decision: ApprovalDecision; note?: string },
    ): ClaimedAnswer {
      const row = byId(answer.approvalId);
      if (row?.profile_id !== profileId || row.status !== "pending") {
        throw new ApprovalRefusal("approval_unavailable");
      }
      if (row.digest !== answer.digest) throw new ApprovalRefusal("approval_mismatch");
      const changed = db
        .prepare(
          "UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
        )
        .run(
          answer.decision === "approve" ? "approved" : "rejected",
          answer.note ?? null,
          new Date(now()).toISOString(),
          row.id,
        );
      const decided = byId(row.id);
      if (changed.changes === 0 || decided === undefined) {
        throw new ApprovalRefusal("approval_unavailable");
      }
      return { approval: toApproval(decided), taskId: decided.task_id };
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>;
