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

/** What an Approval stands for: a parked Tool call, or a Shopping List batch waiting to be applied. */
export type ApprovalSource = "tool_call" | "shopping_list_batch";

/**
 * Applies an answer to the thing an Approval stands for, inside the answer's transaction:
 * - `"applied"`: done as answered.
 * - `"denied"`: approving found it can no longer be applied (for example, edit access was revoked),
 *   so it was denied and the Approval records a rejection.
 * - `"refused"`: the Profile may not decide it now (for example, the Owner must review it), so nothing
 *   changes and the answer is refused.
 */
export type ApprovalSettler = (
  ref: string,
  decision: ApprovalDecision,
  profileId: string,
) => "applied" | "denied" | "refused";

/** The status an Approval records for an answer. */
function statusFor(decision: ApprovalDecision): "approved" | "rejected" {
  return decision === "approve" ? "approved" : "rejected";
}

export interface ShoppingBatchApproval {
  profileId: string;
  operationId: string;
  agentName: string;
  threadId: string;
  listName: string;
  items: string[];
}

/** The fixed shape of a Shopping List batch on an Approval card. */
export const SHOPPING_BATCH_TOOL = {
  name: "shopping_list_add_batch",
  label: "Add to a Shopping List",
  risk: "write",
} as const;

type Listener = (approval: Approval) => void;

/**
 * Durable Approval records, kept in the Profiles database beside the Profiles they belong to. The
 * record is the source of truth for an answer: a parked call's gate obeys it when it wakes, and a
 * Shopping List batch is applied in the same transaction that records it. Every change is announced
 * to the Profile's listeners, so each of its devices sees it live.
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
  const columns = new Set(
    (db.prepare("PRAGMA table_info(approvals)").all() as unknown as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("source")) {
    db.exec("ALTER TABLE approvals ADD COLUMN source TEXT NOT NULL DEFAULT 'tool_call'");
  }
  if (!columns.has("source_ref")) db.exec("ALTER TABLE approvals ADD COLUMN source_ref TEXT");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS approvals_source_ref ON approvals (source, source_ref) WHERE source_ref IS NOT NULL",
  );

  const listeners = new Map<string, Set<Listener>>();
  const allProfileListeners = new Set<(approval: Approval, profileId: string) => void>();
  const settlers = new Map<ApprovalSource, ApprovalSettler>();

  const byId = (id: string) =>
    db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
      (Row & { source: ApprovalSource; source_ref: string | null }) | undefined;

  function insert(
    record: ShownCall & {
      callKey: string;
      taskId: number;
      profileId: string;
      agentName: string;
      threadId: string;
      source: ApprovalSource;
      sourceRef: string | null;
    },
  ): { approval: Approval; created: boolean } {
    const created = now();
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO approvals
           (id, call_key, profile_id, task_id, agent_name, thread_id, tool, tool_label, risk,
            arguments, digest, status, created_at, expires_at, source, source_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        `apv-${randomUUID()}`,
        record.callKey,
        record.profileId,
        record.taskId,
        record.agentName,
        record.threadId,
        record.tool,
        record.toolLabel,
        record.risk,
        JSON.stringify(record.arguments),
        approvalDigest(record),
        new Date(created).toISOString(),
        new Date(created + APPROVAL_LIFETIME_MS).toISOString(),
        record.source,
        record.sourceRef,
      );
    const row = db
      .prepare("SELECT * FROM approvals WHERE call_key = ?")
      .get(record.callKey) as unknown as Row;
    return { approval: toApproval(row), created: inserted.changes > 0 };
  }

  function decide(
    id: string,
    status: "approved" | "rejected",
    note: string | undefined,
  ): Approval | undefined {
    const changed = db
      .prepare(
        "UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(status, note ?? null, new Date(now()).toISOString(), id);
    const row = byId(id);
    return changed.changes > 0 && row !== undefined ? toApproval(row) : undefined;
  }

  /** Called only after the change is committed. A failing listener never undoes or hides it. */
  function announce(approval: Approval, profileId: string): void {
    const calls = [
      ...[...(listeners.get(profileId) ?? [])].map((listener) => () => {
        listener(approval);
      }),
      ...[...allProfileListeners].map((listener) => () => {
        listener(approval, profileId);
      }),
    ];
    for (const call of calls) {
      try {
        call();
      } catch {
        // A view that fails to update catches up from its next snapshot.
      }
    }
  }

  return {
    /** Listen to every Profile's Approval changes, such as to notify devices. Returns `stop`. */
    subscribeAll(listener: (approval: Approval, profileId: string) => void): () => void {
      allProfileListeners.add(listener);
      return () => allProfileListeners.delete(listener);
    },

    /** Listen to every change of `profileId`'s Approvals. Returns the unsubscribe function. */
    subscribe(profileId: string, listener: Listener): () => void {
      const set = listeners.get(profileId) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(profileId, set);
      return () => {
        set.delete(listener);
        if (set.size === 0 && listeners.get(profileId) === set) listeners.delete(profileId);
      };
    },

    /** Applies answers to Approvals of `source` inside the answer's transaction. */
    settleWith(source: ApprovalSource, settler: ApprovalSettler): void {
      settlers.set(source, settler);
    },

    /**
     * The Approval for a parked call, created on the first run of its gate and announced then. Reruns
     * after a wake or a restart find the same record, so a call gets exactly one Approval.
     */
    park(call: ParkedCall): Approval {
      const { approval, created } = insert({ ...call, source: "tool_call", sourceRef: null });
      if (created) announce(approval, call.profileId);
      return approval;
    },

    /**
     * Record a Shopping List batch waiting for its Profile, inside the caller's transaction. The caller
     * announces it with `announce` once that transaction commits.
     */
    parkShoppingBatch(batch: ShoppingBatchApproval): Approval {
      return insert({
        callKey: `shopping:${batch.operationId}`,
        taskId: 0,
        profileId: batch.profileId,
        agentName: batch.agentName,
        threadId: batch.threadId,
        tool: SHOPPING_BATCH_TOOL.name,
        toolLabel: SHOPPING_BATCH_TOOL.label,
        risk: SHOPPING_BATCH_TOOL.risk,
        arguments: { list: batch.listName, items: batch.items },
        source: "shopping_list_batch",
        sourceRef: batch.operationId,
      }).approval;
    },

    announce(approval: Approval, profileId: string): void {
      announce(approval, profileId);
    },

    /**
     * Record that the thing behind an Approval was resolved elsewhere (the Shopping List Page), inside
     * the caller's transaction. Returns the changed Approval for the caller to announce.
     */
    settledElsewhere(
      source: ApprovalSource,
      ref: string,
      decision: ApprovalDecision,
    ): { approval: Approval; profileId: string } | undefined {
      const row = db
        .prepare("SELECT id, profile_id FROM approvals WHERE source = ? AND source_ref = ?")
        .get(source, ref) as { id: string; profile_id: string } | undefined;
      if (row === undefined) return undefined;
      const changed = decide(row.id, statusFor(decision), undefined);
      return changed === undefined ? undefined : { approval: changed, profileId: row.profile_id };
    },

    /** Every Approval waiting for a Profile across its Threads and Modules, oldest first. */
    waiting(profileId: string): Approval[] {
      const rows = db
        .prepare(
          "SELECT * FROM approvals WHERE profile_id = ? AND status = 'pending' ORDER BY created_at, id",
        )
        .all(profileId) as unknown as Row[];
      return rows.map(toApproval);
    },

    /**
     * Record `profileId`'s answer, once, and announce it. Only a pending Approval of that Profile,
     * answered with the digest it was shown, is accepted; the first answer wins atomically and later
     * ones are refused. The thing behind it is settled in the same transaction.
     */
    claim(
      profileId: string,
      answer: { approvalId: string; digest: string; decision: ApprovalDecision; note?: string },
    ): ClaimedAnswer & { source: ApprovalSource } {
      db.exec("BEGIN IMMEDIATE");
      let claimed: ClaimedAnswer & { source: ApprovalSource };
      try {
        const row = byId(answer.approvalId);
        if (row?.profile_id !== profileId || row.status !== "pending") {
          throw new ApprovalRefusal("approval_unavailable");
        }
        if (row.digest !== answer.digest) throw new ApprovalRefusal("approval_mismatch");
        const settler = row.source_ref === null ? undefined : settlers.get(row.source);
        const outcome =
          settler === undefined || row.source_ref === null
            ? "applied"
            : settler(row.source_ref, answer.decision, profileId);
        if (outcome === "refused") throw new ApprovalRefusal("approval_unavailable");
        const decided =
          outcome === "applied"
            ? decide(row.id, statusFor(answer.decision), answer.note)
            : decide(row.id, "rejected", "This could no longer be applied, so nothing changed.");
        if (decided === undefined) throw new ApprovalRefusal("approval_unavailable");
        claimed = { approval: decided, taskId: row.task_id, source: row.source };
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      announce(claimed.approval, profileId);
      return claimed;
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>;
