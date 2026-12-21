import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  Approval,
  ApprovalDecision,
  ApprovalDecisionPreference,
  ApprovalRisk,
  ApprovalStatus,
  AttachmentRef,
  ProtocolErrorCode,
  RuleChangeChannel,
} from "@alfred/protocol";
import { MAIN_AGENT_ID, OWNER_ID, type AgentOrigin } from "./agent-config.ts";
import { SHOPPING_BATCH_TOOL, createToolCatalog, type ToolCatalog } from "./tool-catalog.ts";
import type { PinnedAttachment } from "./approval-attachments.ts";
import { delegatedFromOf } from "./delegation.ts";
import {
  RISK_ORDER,
  RuleChangeRefusal,
  createApprovalRules,
  type ApprovalRoute,
} from "./approval-rules.ts";

export type { ApprovalRoute };

/** An unanswered Approval expires this long after it was created, and counts as rejected. */
export const APPROVAL_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** One reminder goes out this long before an unanswered Approval expires. */
export const APPROVAL_REMINDER_LEAD_MS = 24 * 60 * 60 * 1000;

/** A gated call whose outcome a restart left unknown. */
export interface UncertainCallInput {
  profileId: string;
  agentId: string;
  threadId: string;
  tool: string;
  toolLabel: string;
  arguments: Record<string, unknown>;
}

/** What a recovering device is told of a call with an unknown outcome; never its arguments. */
export interface UncertainCall {
  tool: string;
  toolLabel: string;
  threadId: string;
  agentId: string;
  since: string;
}

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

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
 * Identifies one Tool call across its gate's reruns. Each Agent of each Profile has its own Harness,
 * so task ids repeat between them and the key includes both. The Main Agent's keys keep the shape
 * they had before Subagents, so calls parked before an upgrade still find their Approval.
 */
export function callKeyOf(
  profileId: string,
  taskId: unknown,
  callId: string,
  agentId: string = MAIN_AGENT_ID,
): string {
  return agentId === MAIN_AGENT_ID
    ? `${profileId}:${String(taskId)}:${callId}`
    : `${profileId}:${agentId}:${String(taskId)}:${callId}`;
}

/** What the Profile is shown for a call: the Tool and its label, the arguments and the Risk level. */
export interface ShownCall {
  tool: string;
  toolLabel: string;
  risk: ApprovalRisk;
  arguments: Record<string, Json>;
  /** The Attachments the arguments refer to; the Approval is pinned to their content. */
  attachments?: PinnedAttachment[];
}

/**
 * SHA-256 of what the Profile is shown, ignoring the order of argument keys. It includes the
 * content hash of each Attachment the call refers to, so a changed or removed file changes it.
 */
export function approvalDigest(shown: ShownCall): string {
  const pinned = (shown.attachments ?? []).map((attachment) => ({
    id: attachment.ref.id,
    removed: attachment.ref.removed === true,
    sha256: attachment.sha256,
  }));
  const value = canonical({
    arguments: shown.arguments,
    ...(pinned.length > 0 ? { attachments: pinned } : {}),
    risk: shown.risk,
    tool: shown.tool,
    toolLabel: shown.toolLabel,
  });
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface ParkedCall extends ShownCall, AgentOrigin {
  callKey: string;
  taskId: number;
  /** The Profile whose Agent made the call. */
  profileId: string;
  /** The Profile that answers: the caller, or the Owner when an Owner rule applies. */
  deciderId: string;
}

/** An Approval a Profile just answered, and the parked task to wake. */
export interface ClaimedAnswer {
  approval: Approval;
  /** The Profile whose Agent made the call. */
  profileId: string;
  /** The Agent of that Profile whose Harness holds the parked task. */
  agentId: string;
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
  approval_standing_unavailable:
    "Standing Approval can't be granted for this call, so it is still waiting.",
};

/** Why an answer was not accepted, mapped onto the protocol's error codes. */
export class ApprovalRefusal extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode) {
    super(REFUSAL_MESSAGES[code]);
    this.code = code;
  }
}

/** The call key of the Approval for the Shopping List batch `operationId`. */
export function shoppingBatchCallKey(operationId: string): string {
  return `shopping:${operationId}`;
}

/** What an Approval stands for: a parked Tool call, or a Shopping List batch waiting to be applied. */
export type ApprovalSource = "tool_call" | "shopping_list_batch";

interface Row {
  id: string;
  profile_id: string;
  decider_id: string;
  requested_by: string | null;
  /** The name the Profile saved for the Agent, which overrides the one it asked with. */
  saved_agent_name: string | null;
  task_id: number;
  agent_id: string;
  agent_name: string;
  thread_id: string;
  tool: string;
  tool_label: string;
  risk: ApprovalRisk;
  arguments: string;
  attachments: string | null;
  digest: string;
  status: ApprovalStatus;
  note: string | null;
  created_at: string;
  expires_at: string;
  source: ApprovalSource;
  source_ref: string | null;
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
  decision: ApprovalDecision | "cancel",
  profileId: string,
) => "applied" | "denied" | "refused";

/** The status an Approval records for an answer. */
function statusFor(decision: ApprovalDecision): "approved" | "rejected" {
  return decision === "approve" ? "approved" : "rejected";
}

export interface ShoppingBatchApproval extends AgentOrigin {
  profileId: string;
  deciderId: string;
  /** The batch Tool's effective Risk level for the calling Profile, from the shared rules. */
  risk: ApprovalRisk;
  operationId: string;
  listName: string;
  items: string[];
  /**
   * The Tool call's task when the batch's call waits for the answer, such as in a delegated Thread:
   * settling the Approval then wakes it. A batch made without one returns to its Agent at once.
   */
  taskId?: number;
}

type Listener = (approval: Approval) => void;

/**
 * Approvals tables made before Delegation could be cancelled refuse the `cancelled` status in their
 * CHECK. SQLite cannot change a CHECK in place, so such a table is rebuilt once, rows and all.
 */
function allowCancelledStatus(db: DatabaseSync): void {
  const table = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'approvals'")
    .get() as { sql: string } | undefined;
  if (table === undefined || table.sql.includes("'cancelled'")) return;
  const rebuilt = table.sql
    .replace(/^CREATE TABLE "?approvals"?/, "CREATE TABLE approvals_rebuilt")
    .replace("'expired')", "'expired', 'cancelled')");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(rebuilt);
    db.exec("INSERT INTO approvals_rebuilt SELECT * FROM approvals");
    db.exec("DROP TABLE approvals");
    db.exec("ALTER TABLE approvals_rebuilt RENAME TO approvals");
    db.exec(
      "CREATE INDEX IF NOT EXISTS approvals_waiting ON approvals (profile_id, thread_id, status)",
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Durable Approval records and the rules that decide them, kept in the Profiles database beside the
 * Profiles they belong to. The record is the source of truth for an answer: a parked call's gate
 * obeys it when it wakes, and a Shopping List batch is applied in the same transaction that records
 * it. Every change is announced to the answering Profile's listeners, so each of its devices sees it
 * live.
 */
export function createApprovalStore(
  db: DatabaseSync,
  now: () => number = Date.now,
  catalog: ToolCatalog = createToolCatalog(),
) {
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
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
      note TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_waiting ON approvals (profile_id, thread_id, status);
  `);
  const { grantStandingWithin, applyActionPreferenceWithin, announceRecorded, ...rules } =
    createApprovalRules(db, now, catalog);
  const columns = new Set(
    (db.prepare("PRAGMA table_info(approvals)").all() as unknown as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  if (!columns.has("source")) {
    db.exec("ALTER TABLE approvals ADD COLUMN source TEXT NOT NULL DEFAULT 'tool_call'");
  }
  if (!columns.has("source_ref")) db.exec("ALTER TABLE approvals ADD COLUMN source_ref TEXT");
  if (!columns.has("attachments")) db.exec("ALTER TABLE approvals ADD COLUMN attachments TEXT");
  if (!columns.has("reminded_at")) db.exec("ALTER TABLE approvals ADD COLUMN reminded_at TEXT");
  if (!columns.has("decider_id")) {
    db.exec("ALTER TABLE approvals ADD COLUMN decider_id TEXT");
    db.exec("UPDATE approvals SET decider_id = profile_id WHERE decider_id IS NULL");
  }
  // Approvals from before Subagents all came from the Main Agent.
  if (!columns.has("agent_id")) {
    db.exec(`ALTER TABLE approvals ADD COLUMN agent_id TEXT NOT NULL DEFAULT '${MAIN_AGENT_ID}'`);
  }
  allowCancelledStatus(db);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS approvals_source_ref ON approvals (source, source_ref)
      WHERE source_ref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS approvals_by_decider ON approvals (decider_id, status);
    CREATE INDEX IF NOT EXISTS approvals_by_expiry ON approvals (status, expires_at);
  `);

  // A gated call a restart cut off after it started: whether its change happened is unknown.
  db.exec(`
    CREATE TABLE IF NOT EXISTS uncertain_calls (
      profile_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      call_digest TEXT NOT NULL,
      tool_label TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, agent_id, tool, call_digest)
    );
  `);
  const uncertainDigest = (tool: string, args: Record<string, unknown>) =>
    createHash("sha256")
      .update(JSON.stringify(canonical({ arguments: args as Json, tool })))
      .digest("hex");

  const listeners = new Map<string, Set<Listener>>();
  const parkedBatchListeners = new Set<(call: ClaimedAnswer) => void>();
  const allProfileListeners = new Set<(approval: Approval, profileId: string) => void>();
  const settlers = new Map<ApprovalSource, ApprovalSettler>();

  // An Approval routed to someone else names the Profile whose Agent asked. Every Approval names
  // its Agent as the Profile now calls it: the saved name, else the definition's.
  const SELECT = `
    SELECT a.*, CASE WHEN a.decider_id <> a.profile_id THEN p.username END AS requested_by,
      ap.name AS saved_agent_name
    FROM approvals a LEFT JOIN profiles p ON p.id = a.profile_id
      LEFT JOIN agent_appearances ap ON ap.profile_id = a.profile_id AND ap.agent_id = a.agent_id`;

  const byId = (id: string) =>
    db.prepare(`${SELECT} WHERE a.id = ?`).get(id) as unknown as Row | undefined;
  const byCallKey = (callKey: string) =>
    db.prepare(`${SELECT} WHERE a.call_key = ?`).get(callKey) as unknown as Row | undefined;

  function toApproval(row: Row): Approval {
    const delegatedFrom = delegatedFromOf(row.agent_id, row.thread_id);
    const args = JSON.parse(row.arguments) as Record<string, Json>;
    const agentName = row.saved_agent_name ?? row.agent_name;
    const policy = rules.policyForApproval({
      profileId: row.profile_id,
      deciderId: row.decider_id,
      agentId: row.agent_id,
      agentName,
      tool: row.tool,
      toolLabel: row.tool_label,
      declared: row.risk,
      arguments: args,
    });
    return {
      id: row.id,
      agentName,
      agentId: row.agent_id,
      threadId: row.thread_id,
      ...(delegatedFrom !== undefined ? { delegatedFrom } : {}),
      tool: row.tool,
      toolLabel: row.tool_label,
      risk: row.risk,
      arguments: args,
      ...(row.attachments !== null
        ? { attachments: JSON.parse(row.attachments) as AttachmentRef[] }
        : {}),
      digest: row.digest,
      status: row.status,
      ...(row.note !== null ? { note: row.note } : {}),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(row.requested_by !== null ? { requestedBy: row.requested_by } : {}),
      policy,
    };
  }

  function insert(
    record: ShownCall &
      AgentOrigin & {
        callKey: string;
        taskId: number;
        profileId: string;
        deciderId: string;
        source: ApprovalSource;
        sourceRef: string | null;
      },
  ): { approval: Approval; created: boolean } {
    const created = now();
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO approvals
           (id, call_key, profile_id, decider_id, task_id, agent_id, agent_name, thread_id, tool,
            tool_label, risk, arguments, digest, status, created_at, expires_at, source, source_ref,
            attachments)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(
        `apv-${randomUUID()}`,
        record.callKey,
        record.profileId,
        record.deciderId,
        record.taskId,
        record.agentId,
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
        record.attachments === undefined || record.attachments.length === 0
          ? null
          : JSON.stringify(record.attachments.map((attachment) => attachment.ref)),
      );
    const row = byCallKey(record.callKey) as Row;
    return { approval: toApproval(row), created: inserted.changes > 0 };
  }

  function decide(
    id: string,
    status: "approved" | "rejected" | "expired" | "cancelled",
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
    // A Shopping List batch whose Tool call waits is woken however its Approval was settled: from
    // the inbox, from the Shopping List Page, or by expiring.
    const row = approval.status === "pending" ? undefined : byId(approval.id);
    if (row?.source === "shopping_list_batch" && row.task_id > 0) {
      const woken: ClaimedAnswer = {
        approval,
        profileId: row.profile_id,
        agentId: row.agent_id,
        taskId: row.task_id,
      };
      for (const listener of parkedBatchListeners) {
        calls.push(() => {
          listener(woken);
        });
      }
    }
    for (const call of calls) {
      try {
        call();
      } catch {
        // A view that fails to update catches up from its next snapshot.
      }
    }
  }

  /**
   * Applies an individual action preference inside `claim`'s transaction.
   * Refuses if the Approval was routed from another Profile, or if `remember` is requested on
   * a rejection or a `destructive` call or when the rules forbid Standing Approval.
   */
  function applyPreference(
    row: Row,
    deciderId: string,
    decision: ApprovalDecision,
    preference: ApprovalDecisionPreference,
    channel?: RuleChangeChannel,
  ): number[] {
    if (row.profile_id !== deciderId) {
      throw new ApprovalRefusal("approval_standing_unavailable");
    }
    if (preference.choice === "remember" && (decision !== "approve" || row.risk !== "write")) {
      throw new ApprovalRefusal("approval_standing_unavailable");
    }
    try {
      return applyActionPreferenceWithin({
        profileId: deciderId,
        agentId: row.agent_id,
        agentName: row.saved_agent_name ?? row.agent_name,
        tool: row.tool,
        toolLabel: row.tool_label,
        declared: row.risk,
        arguments: JSON.parse(row.arguments) as Record<string, Json>,
        choice: preference.choice,
        ...(preference.unattended === undefined ? {} : { unattended: preference.unattended }),
        ...(preference.expiresAt === undefined ? {} : { expiresAt: preference.expiresAt }),
        ...(channel === undefined ? {} : { channel }),
      });
    } catch (error) {
      if (error instanceof RuleChangeRefusal) {
        throw new ApprovalRefusal("approval_standing_unavailable");
      }
      throw error;
    }
  }

  /**
   * Grants the decider's Standing Approval for the Tool behind `row`, inside `claim`'s transaction.
   * Only an approval of a `write` call from the decider's own Agent can carry it.
   */
  function grantStanding(
    row: Row,
    deciderId: string,
    decision: ApprovalDecision,
    channel?: RuleChangeChannel,
  ) {
    if (decision !== "approve" || row.profile_id !== deciderId || row.risk !== "write") {
      throw new ApprovalRefusal("approval_standing_unavailable");
    }
    try {
      return grantStandingWithin(deciderId, row.tool, channel);
    } catch (error) {
      if (error instanceof RuleChangeRefusal) {
        throw new ApprovalRefusal("approval_standing_unavailable");
      }
      throw error;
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

  return {
    now,
    /** Every Tool Alfred registers, which the gate and the Permissions page read. */
    catalog,
    ...rules,

    /**
     * Records a gated call a restart cut off after it started: its change may or may not have
     * happened. The same call asks for a fresh decision until the Profile gives one.
     */
    markUncertain(call: UncertainCallInput): void {
      db.prepare(
        `INSERT OR REPLACE INTO uncertain_calls
           (profile_id, agent_id, tool, call_digest, tool_label, thread_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        call.profileId,
        call.agentId,
        call.tool,
        uncertainDigest(call.tool, call.arguments),
        call.toolLabel,
        call.threadId,
        new Date(now()).toISOString(),
      );
    },
    /** Whether this exact call's last attempt ended with an unknown outcome. */
    isUncertain(call: Pick<UncertainCallInput, "profileId" | "agentId" | "tool" | "arguments">) {
      return (
        db
          .prepare(
            `SELECT 1 FROM uncertain_calls
             WHERE profile_id = ? AND agent_id = ? AND tool = ? AND call_digest = ?`,
          )
          .get(
            call.profileId,
            call.agentId,
            call.tool,
            uncertainDigest(call.tool, call.arguments),
          ) !== undefined
      );
    },
    /** The Profile decided the call again: its outcome is no longer an open question. */
    resolveUncertain(
      call: Pick<UncertainCallInput, "profileId" | "agentId" | "tool" | "arguments">,
    ) {
      db.prepare(
        `DELETE FROM uncertain_calls
         WHERE profile_id = ? AND agent_id = ? AND tool = ? AND call_digest = ?`,
      ).run(call.profileId, call.agentId, call.tool, uncertainDigest(call.tool, call.arguments));
    },
    /** Calls of `profileId` whose outcome is unknown, oldest first, as a recovering device shows them. */
    uncertainCalls(profileId: string): UncertainCall[] {
      return (
        db
          .prepare(
            `SELECT tool, tool_label, thread_id, agent_id, created_at FROM uncertain_calls
             WHERE profile_id = ? ORDER BY created_at`,
          )
          .all(profileId) as unknown as {
          tool: string;
          tool_label: string;
          thread_id: string;
          agent_id: string;
          created_at: string;
        }[]
      ).map((row) => ({
        tool: row.tool,
        toolLabel: row.tool_label,
        threadId: row.thread_id,
        agentId: row.agent_id,
        since: row.created_at,
      }));
    },

    /** Listen to every Profile's Approval changes, such as to notify devices. Returns `stop`. */
    subscribeAll(listener: (approval: Approval, deciderId: string) => void): () => void {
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

    /**
     * Listen for the Shopping List batches whose Tool call waits for their Approval, as each is
     * settled, to wake the call. Returns `stop`.
     */
    subscribeParkedBatches(listener: (call: ClaimedAnswer) => void): () => void {
      parkedBatchListeners.add(listener);
      return () => parkedBatchListeners.delete(listener);
    },

    /** Applies answers to Approvals of `source` inside the answer's transaction. */
    settleWith(source: ApprovalSource, settler: ApprovalSettler): void {
      settlers.set(source, settler);
    },

    /**
     * Whether the rules now in force ask more of a call than its Approval did: a stricter Risk level,
     * or the Owner where someone else answered. Such an answer no longer covers the call (ADR 0006).
     * A loosening never blocks, even when it means someone else would now be asked: the Owner's
     * answer still covers a call the rules no longer route to the Owner.
     */
    outdatedBy(approvalId: string, route: ApprovalRoute): boolean {
      const row = byId(approvalId);
      if (row === undefined || !route.ask) return false;
      return (
        RISK_ORDER[route.risk] > RISK_ORDER[row.risk] ||
        (route.deciderId === OWNER_ID && row.decider_id !== OWNER_ID)
      );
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
        callKey: shoppingBatchCallKey(batch.operationId),
        taskId: batch.taskId ?? 0,
        profileId: batch.profileId,
        deciderId: batch.deciderId,
        agentId: batch.agentId,
        agentName: batch.agentName,
        threadId: batch.threadId,
        tool: SHOPPING_BATCH_TOOL.name,
        toolLabel: SHOPPING_BATCH_TOOL.label,
        risk: batch.risk,
        arguments: { list: batch.listName, items: batch.items },
        source: "shopping_list_batch",
        sourceRef: batch.operationId,
      }).approval;
    },

    /** Who answers the Approval for `ref` of `source`, and at which Risk level. */
    awaiting(
      source: ApprovalSource,
      ref: string,
    ): { deciderId: string; risk: ApprovalRisk } | undefined {
      const row = db
        .prepare("SELECT decider_id, risk FROM approvals WHERE source = ? AND source_ref = ?")
        .get(source, ref) as { decider_id: string; risk: ApprovalRisk } | undefined;
      return row === undefined ? undefined : { deciderId: row.decider_id, risk: row.risk };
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
            woken.push({
              approval: expired,
              profileId: row.profile_id,
              agentId: row.agent_id,
              taskId: row.task_id,
            });
          }
        } catch (error) {
          failed += 1;
          onError(error);
        }
      }
      return { woken, failed };
    },

    /**
     * Marks every Approval still pending for a parked call or a Shopping List batch that `agentId` of
     * `profileId` made in `threadId` as cancelled, and announces each: the work that asked was
     * stopped, so they leave the inbox. A batch is cancelled in the same transaction. Returns them.
     */
    cancelPending(target: { profileId: string; agentId: string; threadId: string }): Approval[] {
      const rows = db
        .prepare(
          `SELECT id, decider_id, source, source_ref FROM approvals
             WHERE profile_id = ? AND agent_id = ? AND thread_id = ? AND status = 'pending'
             ORDER BY created_at, id`,
        )
        .all(target.profileId, target.agentId, target.threadId) as unknown as Pick<
        Row,
        "id" | "decider_id" | "source" | "source_ref"
      >[];
      const cancelled: Approval[] = [];
      for (const row of rows) {
        db.exec("BEGIN IMMEDIATE");
        let approval: Approval | undefined;
        try {
          const settler = row.source_ref === null ? undefined : settlers.get(row.source);
          if (settler !== undefined && row.source_ref !== null) {
            settler(row.source_ref, "cancel", target.profileId);
          }
          approval = decide(row.id, "cancelled", undefined);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        if (approval === undefined) continue;
        cancelled.push(approval);
        announce(approval, row.decider_id);
      }
      return cancelled;
    },

    /** How many Approvals wait for `deciderId`: the number on the app's badge. */
    waitingCount(deciderId: string): number {
      return this.waiting(deciderId).length;
    },

    /** Whether `threadId` currently has any pending Approval. */
    hasPendingInThread(threadId: string): boolean {
      return (
        db
          .prepare("SELECT 1 FROM approvals WHERE thread_id = ? AND status = 'pending'")
          .get(threadId) !== undefined
      );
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
     *
     * With `allowFromNowOn`, approving also grants the decider's Standing Approval for the Tool, in
     * the same transaction, so neither is recorded without the other. It is accepted only when the
     * decider is the Profile whose Agent made the call, the call is `write` and the rules allow the
     * grant; otherwise the answer is refused and the Approval keeps waiting.
     */
    claim(
      deciderId: string,
      answer: {
        approvalId: string;
        digest: string;
        decision: ApprovalDecision;
        note?: string;
        allowFromNowOn?: boolean;
        preference?: ApprovalDecisionPreference;
      },
      checks: { passwordVerified: boolean; channel?: RuleChangeChannel },
    ): ClaimedAnswer & { source: ApprovalSource } {
      db.exec("BEGIN IMMEDIATE");
      let claimed: ClaimedAnswer & { source: ApprovalSource };
      const grantedIds: number[] = [];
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
        if (answer.allowFromNowOn === true && answer.preference !== undefined) {
          throw new ApprovalRefusal("approval_standing_unavailable");
        }
        if (answer.allowFromNowOn === true) {
          const granted = grantStanding(row, deciderId, answer.decision, checks.channel);
          if (granted !== undefined) grantedIds.push(granted);
        }
        if (answer.preference !== undefined) {
          grantedIds.push(
            ...applyPreference(row, deciderId, answer.decision, answer.preference, checks.channel),
          );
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
          agentId: row.agent_id,
          taskId: row.task_id,
          source: row.source,
        };
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      announce(claimed.approval, deciderId);
      for (const id of grantedIds) announceRecorded(id);
      return claimed;
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>;
