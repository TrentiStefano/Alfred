import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type {
  Approval,
  ApprovalDecision,
  ApprovalRisk,
  ApprovalStatus,
  ProtocolErrorCode,
} from "@alfred/protocol";

/** An unanswered Approval expires this long after it was created, and counts as rejected. */
export const APPROVAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** One reminder goes out this long before an unanswered Approval expires. */
export const APPROVAL_REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;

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
  /** The Profile whose Agent made the call. */
  profileId: string;
  /** The Profile that answers: the caller, or the Owner when an Owner rule applies. */
  deciderId: string;
  agentName: string;
  threadId: string;
}

/**
 * What a Tool call needs before it runs, decided when the call reaches its gate: nothing, or an
 * Approval at the effective Risk level from `deciderId`.
 */
export type ApprovalRoute = { ask: false } | { ask: true; risk: ApprovalRisk; deciderId: string };

/** An Approval a Profile just answered, and the parked task to wake. */
export interface ClaimedAnswer {
  approval: Approval;
  /** The Profile whose Agent made the call, whose Harness holds the parked task. */
  profileId: string;
  taskId: number;
}

/** A parked call whose Approval just expired, to wake so its Agent hears about it. */
export type ExpiredCall = ClaimedAnswer;

type RefusalCode = Extract<ProtocolErrorCode, `approval_${string}`>;

const REFUSAL_MESSAGES: Record<RefusalCode, string> = {
  approval_unavailable: "This Approval is not waiting for you.",
  approval_mismatch: "This Approval no longer matches the call that is waiting.",
  approval_password_required: "Enter your password to approve a destructive call.",
  approval_password_rejected: "That password is not right, so the call is still waiting.",
};

/** Why an answer was not accepted, mapped onto the protocol's error codes. */
export class ApprovalRefusal extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode) {
    super(REFUSAL_MESSAGES[code]);
    this.code = code;
  }
}

/** What an Approval stands for: a parked Tool call, or a Shopping List batch waiting to be applied. */
export type ApprovalSource = "tool_call" | "shopping_list_batch";

interface Row {
  id: string;
  profile_id: string;
  decider_id: string;
  requested_by: string | null;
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
  source: ApprovalSource;
  source_ref: string | null;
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
    ...(row.requested_by !== null ? { requestedBy: row.requested_by } : {}),
  };
}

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
  deciderId: string;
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

const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, destructive: 2 };

function stricter(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

/** Where the Owner's baseline for a Tool is kept, beside each Profile's own raises. */
const OWNER_BASELINE = "";

type Listener = (approval: Approval) => void;

/**
 * Durable Approval records and the rules that decide them, kept in the Profiles database beside the
 * Profiles they belong to. The record is the source of truth for an answer: a parked call's gate
 * obeys it when it wakes, and a Shopping List batch is applied in the same transaction that records
 * it. Every change is announced to the answering Profile's listeners, so each of its devices sees it
 * live.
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
    CREATE TABLE IF NOT EXISTS tool_risk_levels (
      tool TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      risk TEXT NOT NULL CHECK (risk IN ('read', 'write', 'destructive')),
      PRIMARY KEY (tool, profile_id)
    );
    CREATE TABLE IF NOT EXISTS tool_owner_explicit (tool TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tool_standing_approvals (
      profile_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      PRIMARY KEY (profile_id, tool)
    );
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
  if (!columns.has("reminded_at")) db.exec("ALTER TABLE approvals ADD COLUMN reminded_at TEXT");
  if (!columns.has("decider_id")) {
    db.exec("ALTER TABLE approvals ADD COLUMN decider_id TEXT");
    db.exec("UPDATE approvals SET decider_id = profile_id WHERE decider_id IS NULL");
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS approvals_source_ref ON approvals (source, source_ref)
      WHERE source_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS approvals_by_decider ON approvals (decider_id, status);
    CREATE INDEX IF NOT EXISTS approvals_by_expiry ON approvals (status, expires_at);
  `);

  const listeners = new Map<string, Set<Listener>>();
  const allProfileListeners = new Set<(approval: Approval, profileId: string) => void>();
  const settlers = new Map<ApprovalSource, ApprovalSettler>();

  // An Approval routed to someone else names the Profile whose Agent asked.
  const SELECT = `
    SELECT a.*, CASE WHEN a.decider_id <> a.profile_id THEN p.username END AS requested_by
    FROM approvals a LEFT JOIN profiles p ON p.id = a.profile_id`;

  const byId = (id: string) =>
    db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as unknown as Row | undefined;
  const byCallKey = (callKey: string) =>
    db.prepare(`${SELECT} WHERE a.call_key = ?`).get(callKey) as unknown as Row | undefined;

  function insert(
    record: ShownCall & {
      callKey: string;
      taskId: number;
      profileId: string;
      deciderId: string;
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
           (id, call_key, profile_id, decider_id, task_id, agent_name, thread_id, tool, tool_label,
            risk, arguments, digest, status, created_at, expires_at, source, source_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        `apv-${randomUUID()}`,
        record.callKey,
        record.profileId,
        record.deciderId,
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
    const row = byCallKey(record.callKey) as Row;
    return { approval: toApproval(row), created: inserted.changes > 0 };
  }

  function decide(
    id: string,
    status: "approved" | "rejected" | "expired",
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
  function announce(approval: Approval, deciderId: string): void {
    const calls = [
      ...[...(listeners.get(deciderId) ?? [])].map((listener) => () => {
        listener(approval);
      }),
      ...[...allProfileListeners].map((listener) => () => {
        listener(approval, deciderId);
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

  const isDue = (row: Row) => row.status === "pending" && Date.parse(row.expires_at) <= now();

  /**
   * Expires `row` if it is still pending and due. A Shopping List batch is denied in the same
   * transaction, as its own Profile, so expiry never depends on who was asked to answer it.
   */
  function expire(row: Row): Approval | undefined {
    db.exec("BEGIN IMMEDIATE");
    let expired: Approval | undefined;
    try {
      const current = byId(row.id);
      if (current !== undefined && isDue(current)) {
        const settler = current.source_ref === null ? undefined : settlers.get(current.source);
        if (settler !== undefined && current.source_ref !== null) {
          settler(current.source_ref, "reject", current.profile_id);
        }
        expired = decide(current.id, "expired", undefined);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (expired !== undefined) announce(expired, row.decider_id);
    return expired;
  }

  function effectiveRisk(profileId: string, tool: string, declared: RiskLevel): RiskLevel {
    const levels = db
      .prepare(
        "SELECT profile_id, risk FROM tool_risk_levels WHERE tool = ? AND profile_id IN (?, ?)",
      )
      .all(tool, OWNER_BASELINE, profileId) as unknown as { profile_id: string; risk: RiskLevel }[];
    const baseline = levels.find((level) => level.profile_id === OWNER_BASELINE)?.risk ?? declared;
    const raised = levels.find((level) => level.profile_id === profileId);
    return raised === undefined ? baseline : stricter(baseline, raised.risk);
  }

  return {
    now,

    /** Listen to every Profile's Approval changes, such as to notify devices. Returns `stop`. */
    subscribeAll(listener: (approval: Approval, profileId: string) => void): () => void {
      allProfileListeners.add(listener);
      return () => allProfileListeners.delete(listener);
    },

    /** Listen to every change of the Approvals `profileId` answers. Returns the unsubscribe function. */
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
     * The Owner's baseline Risk level for a Tool, or a Profile's own level for its calls. A Profile
     * can only make its calls stricter: the stricter of the two applies (ADR 0006).
     */
    setToolRiskLevel(tool: string, risk: RiskLevel, profileId?: string): void {
      db.prepare(
        "INSERT INTO tool_risk_levels VALUES (?, ?, ?) ON CONFLICT(tool, profile_id) DO UPDATE SET risk = excluded.risk",
      ).run(tool, profileId ?? OWNER_BASELINE, risk);
    },

    /** The Owner's rule that every call to `tool` needs the Owner's own Approval. */
    setOwnerExplicit(tool: string, required: boolean): void {
      if (required) db.prepare("INSERT OR IGNORE INTO tool_owner_explicit VALUES (?)").run(tool);
      else db.prepare("DELETE FROM tool_owner_explicit WHERE tool = ?").run(tool);
    },

    /** A Profile's Standing Approval for its Agent's `write` calls to `tool`. */
    setStandingApproval(profileId: string, tool: string, granted: boolean): void {
      if (granted) {
        db.prepare("INSERT OR IGNORE INTO tool_standing_approvals VALUES (?, ?)").run(
          profileId,
          tool,
        );
      } else {
        db.prepare("DELETE FROM tool_standing_approvals WHERE profile_id = ? AND tool = ?").run(
          profileId,
          tool,
        );
      }
    },

    /**
     * Decides, when the call runs, whether `profileId`'s call to `tool` needs an Approval and from
     * whom. The Owner's explicit rule always asks the Owner. A `destructive` call always asks, and no
     * Standing Approval covers it.
     */
    route(profileId: string, tool: string, declared: RiskLevel): ApprovalRoute {
      const risk = effectiveRisk(profileId, tool, declared);
      if (risk === "read") return { ask: false };
      const ownerExplicit =
        db.prepare("SELECT 1 FROM tool_owner_explicit WHERE tool = ?").get(tool) !== undefined;
      if (ownerExplicit) return { ask: true, risk, deciderId: "owner" };
      const standing =
        db
          .prepare("SELECT 1 FROM tool_standing_approvals WHERE profile_id = ? AND tool = ?")
          .get(profileId, tool) !== undefined;
      if (risk === "write" && standing) return { ask: false };
      return { ask: true, risk, deciderId: profileId };
    },

    /**
     * Whether the rules now in force ask more of a call than its Approval did: a stricter Risk level,
     * or someone else to answer. Such an answer no longer covers the call (ADR 0006).
     */
    outdatedBy(approvalId: string, route: ApprovalRoute): boolean {
      const row = byId(approvalId);
      if (row === undefined || !route.ask) return false;
      return RISK_ORDER[route.risk] > RISK_ORDER[row.risk] || route.deciderId !== row.decider_id;
    },

    /** The Approval already recorded for a call, if its gate asked for one. */
    forCall(callKey: string): Approval | undefined {
      const row = byCallKey(callKey);
      return row === undefined ? undefined : toApproval(row);
    },

    /**
     * The Approval for a parked call, created on the first run of its gate and announced then. Reruns
     * after a wake or a restart find the same record, so a call gets exactly one Approval.
     */
    park(call: ParkedCall): Approval {
      const { approval, created } = insert({ ...call, source: "tool_call", sourceRef: null });
      if (created) announce(approval, call.deciderId);
      return approval;
    },

    /**
     * Record a Shopping List batch waiting for its decider, inside the caller's transaction. The
     * caller announces it with `announce` once that transaction commits.
     */
    parkShoppingBatch(batch: ShoppingBatchApproval): Approval {
      return insert({
        callKey: `shopping:${batch.operationId}`,
        taskId: 0,
        profileId: batch.profileId,
        deciderId: batch.deciderId,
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

    announce(approval: Approval, deciderId: string): void {
      announce(approval, deciderId);
    },

    /**
     * Record that the thing behind an Approval was resolved elsewhere (the Shopping List Page), inside
     * the caller's transaction. Returns the changed Approval and who answers it, to announce.
     */
    settledElsewhere(
      source: ApprovalSource,
      ref: string,
      decision: ApprovalDecision,
    ): { approval: Approval; deciderId: string } | undefined {
      const row = db
        .prepare("SELECT id, decider_id FROM approvals WHERE source = ? AND source_ref = ?")
        .get(source, ref) as { id: string; decider_id: string } | undefined;
      if (row === undefined) return undefined;
      const changed = decide(row.id, statusFor(decision), undefined);
      return changed === undefined ? undefined : { approval: changed, deciderId: row.decider_id };
    },

    /** Every Approval waiting for `deciderId` across Threads, Modules and Profiles, oldest first. */
    waiting(deciderId: string): Approval[] {
      const rows = db
        .prepare(
          `${SELECT} WHERE a.decider_id = ? AND a.status = 'pending' ORDER BY a.created_at, a.id`,
        )
        .all(deciderId) as unknown as Row[];
      return rows.map(toApproval);
    },

    /** The pending Approval `id`, if `deciderId` is the one to answer it. */
    pendingFor(deciderId: string, id: string): Approval | undefined {
      const row = byId(id);
      return row?.decider_id === deciderId && row.status === "pending"
        ? toApproval(row)
        : undefined;
    },

    /**
     * The current record for a parked call's Approval, expiring it first if it is past due. The gate
     * calls this on every run, so a call parked across its expiry is told once, even after a restart.
     */
    current(approval: Approval): Approval {
      const row = byId(approval.id);
      if (row === undefined) return approval;
      if (isDue(row)) return expire(row) ?? toApproval(byId(approval.id) ?? row);
      return toApproval(row);
    },

    /**
     * Expires every pending Approval past due, and returns the parked calls to wake and how many
     * could not be expired. One that fails does not hold back the others.
     */
    expireDue(onError: (error: unknown) => void): { woken: ExpiredCall[]; failed: number } {
      const due = db
        .prepare(`${SELECT} WHERE a.status = 'pending' AND a.expires_at <= ? ORDER BY a.expires_at`)
        .all(new Date(now()).toISOString()) as unknown as Row[];
      const woken: ExpiredCall[] = [];
      let failed = 0;
      for (const row of due) {
        try {
          const expired = expire(row);
          if (expired !== undefined && row.source === "tool_call") {
            woken.push({ approval: expired, profileId: row.profile_id, taskId: row.task_id });
          }
        } catch (error) {
          failed += 1;
          onError(error);
        }
      }
      return { woken, failed };
    },

    /** How many Approvals wait for `deciderId`: the number on the app's badge. */
    waitingCount(deciderId: string): number {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM approvals WHERE decider_id = ? AND status = 'pending'")
        .get(deciderId) as { n: number };
      return row.n;
    },

    /**
     * Marks every pending Approval within a day of expiring as reminded, and returns them with who
     * answers each. Marking happens first and only once, so a reminder is never sent twice, even
     * across a restart. An Approval answered or expired before then is never reminded.
     */
    claimDueReminders(): { approval: Approval; deciderId: string }[] {
      const nowIso = new Date(now()).toISOString();
      const dueBy = new Date(now() + APPROVAL_REMINDER_LEAD_MS).toISOString();
      const due = db
        .prepare(
          `${SELECT} WHERE a.status = 'pending' AND a.reminded_at IS NULL
             AND a.expires_at <= ? AND a.expires_at > ? ORDER BY a.expires_at`,
        )
        .all(dueBy, nowIso) as unknown as Row[];
      const claim = db.prepare(
        "UPDATE approvals SET reminded_at = ? WHERE id = ? AND status = 'pending' AND reminded_at IS NULL",
      );
      return due
        .filter((row) => claim.run(nowIso, row.id).changes > 0)
        .map((row) => ({ approval: toApproval(row), deciderId: row.decider_id }));
    },

    /** When the next reminder is due, in epoch milliseconds. */
    nextReminder(): number | undefined {
      const row = db
        .prepare(
          "SELECT MIN(expires_at) AS next FROM approvals WHERE status = 'pending' AND reminded_at IS NULL AND expires_at > ?",
        )
        .get(new Date(now()).toISOString()) as { next: string | null } | undefined;
      return row?.next == null ? undefined : Date.parse(row.next) - APPROVAL_REMINDER_LEAD_MS;
    },

    /** When the next pending Approval expires, in epoch milliseconds. */
    nextExpiry(): number | undefined {
      const row = db
        .prepare("SELECT MIN(expires_at) AS next FROM approvals WHERE status = 'pending'")
        .get() as { next: string | null } | undefined;
      return row?.next == null ? undefined : Date.parse(row.next);
    },

    /**
     * Record `deciderId`'s answer, once, and announce it. Only a pending Approval that `deciderId`
     * answers, with the digest it was shown, is accepted; the first answer wins atomically and later
     * ones are refused. Approving a `destructive` call also needs the decider's password, checked by
     * the caller. The thing behind it is settled in the same transaction.
     */
    claim(
      deciderId: string,
      answer: { approvalId: string; digest: string; decision: ApprovalDecision; note?: string },
      checks: { passwordVerified: boolean },
    ): ClaimedAnswer & { source: ApprovalSource } {
      db.exec("BEGIN IMMEDIATE");
      let claimed: ClaimedAnswer & { source: ApprovalSource };
      try {
        const row = byId(answer.approvalId);
        if (row?.decider_id !== deciderId || row.status !== "pending" || isDue(row)) {
          throw new ApprovalRefusal("approval_unavailable");
        }
        if (row.digest !== answer.digest) throw new ApprovalRefusal("approval_mismatch");
        if (
          row.risk === "destructive" &&
          answer.decision === "approve" &&
          !checks.passwordVerified
        ) {
          throw new ApprovalRefusal("approval_password_required");
        }
        const settler = row.source_ref === null ? undefined : settlers.get(row.source);
        const outcome =
          settler === undefined || row.source_ref === null
            ? "applied"
            : settler(row.source_ref, answer.decision, deciderId);
        if (outcome === "refused") throw new ApprovalRefusal("approval_unavailable");
        const decided =
          outcome === "applied"
            ? decide(row.id, statusFor(answer.decision), answer.note)
            : decide(row.id, "rejected", "This could no longer be applied, so nothing changed.");
        if (decided === undefined) throw new ApprovalRefusal("approval_unavailable");
        claimed = {
          approval: decided,
          profileId: row.profile_id,
          taskId: row.task_id,
          source: row.source,
        };
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      announce(claimed.approval, deciderId);
      return claimed;
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>;
