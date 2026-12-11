import type { DatabaseSync } from "node:sqlite";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type {
  ApprovalRisk,
  RuleChange,
  RuleChangeRefusalCode,
  RuleChangeRequest,
  RuleKind,
  RuleValue,
  StandingCall,
  ToolRules,
} from "@alfred/protocol";
import type { ToolCatalog } from "./tool-catalog.ts";
import { OWNER_ID, type AgentOrigin } from "./agent-config.ts";

/**
 * What a Tool call needs before it runs, decided when the call reaches its gate: nothing, or an
 * Approval at the effective Risk level from `deciderId`. A call a Standing Approval lets through
 * carries `standing`, the history entry that granted it.
 */
export type ApprovalRoute =
  { ask: false; standing?: number } | { ask: true; risk: ApprovalRisk; deciderId: string };

/** A Tool's rules as the store keeps them; the Permissions routes add which Agents have it. */
export type StoredToolRules = Omit<ToolRules, "agents">;

/**
 * A Tool call a Standing Approval let run, recorded against the history entry that granted it.
 */
export interface StandingCallRecord extends AgentOrigin {
  callKey: string;
  profileId: string;
  tool: string;
  /** The history entry that granted the Standing Approval. */
  grantChangeId: number;
}

export const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, destructive: 2 };

function stricter(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

/** Where the Owner's baseline for a Tool is kept, beside each Profile's own raises. */
const OWNER_BASELINE = "";

/** Who changes a rule: a signed-in Profile, or Alfred itself (a migration or system change). */
export type RuleActor = { id: string; owner: boolean } | "alfred";

/** Each refusal's HTTP status and the words that explain it. */
const RULE_REFUSALS: Record<RuleChangeRefusalCode, { status: number; message: string }> = {
  invalid_rule_change: { status: 400, message: "This rule change is not valid." },
  rule_not_allowed: { status: 403, message: "The Owner hasn't allowed this change." },
  rule_owner_only: { status: 403, message: "Only the Owner can change this rule." },
  rule_below_baseline: {
    status: 409,
    message: "A Profile can't make a Tool less strict than the Owner's baseline.",
  },
  rule_destructive_standing: {
    status: 409,
    message: "Destructive calls always ask, so no Standing Approval covers them.",
  },
  rule_unknown_tool: { status: 404, message: "Alfred doesn't know this Tool." },
  rule_read_tool: {
    status: 409,
    message: "Read Tools never ask, so neither Owner explicit nor Standing Approval applies.",
  },
  rule_not_governed: {
    status: 409,
    message: "The Approval rules never route this Tool's calls, so they can't be changed for it.",
  },
};

/** Why a rule change was refused, mapped onto the protocol's refusal codes and an HTTP status. */
export class RuleChangeRefusal extends Error {
  readonly code: RuleChangeRefusalCode;
  readonly status: number;

  constructor(code: RuleChangeRefusalCode) {
    super(RULE_REFUSALS[code].message);
    this.code = code;
    this.status = RULE_REFUSALS[code].status;
  }
}

/**
 * Receives each recorded rule change after it is committed, with the id of the Profile it applies
 * to, or `null` when it applies to every Profile.
 */
export type RuleListener = (change: RuleChange, profileId: string | null) => void;

interface HistoryRow {
  id: number;
  at: string;
  actor: string | null;
  tool: string;
  kind: RuleKind;
  profile: string | null;
  from_value: string;
  to_value: string;
  target_id: string | null;
}

/**
 * The rules that decide which Tool calls ask, and whom (ADR 0006): the Owner's baseline Risk level,
 * a Profile's stricter level, the Owner's explicit-Approval rule and each Profile's Standing
 * Approvals. Every change goes through `change`, which checks who may make it, applies it, appends
 * it to the history and announces it once committed.
 */
export function createApprovalRules(
  db: DatabaseSync,
  now: () => number,
  /** Every Tool Alfred registers; Tools missing from it show as "Not available". */
  catalog: ToolCatalog,
) {
  db.exec(`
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
      unattended INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (profile_id, tool)
    );
    CREATE TABLE IF NOT EXISTS tool_standing_allowed (tool TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS standing_calls (
      call_key TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      grant_change_id INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rule_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      actor_id TEXT,
      tool TEXT NOT NULL,
      kind TEXT NOT NULL,
      profile_id TEXT,
      from_value TEXT NOT NULL,
      to_value TEXT NOT NULL
    );
  `);
  const standingColumns = new Set(
    (
      db.prepare("PRAGMA table_info(tool_standing_approvals)").all() as unknown as {
        name: string;
      }[]
    ).map((column) => column.name),
  );
  if (!standingColumns.has("unattended")) {
    db.exec("ALTER TABLE tool_standing_approvals ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0");
  }

  const listeners = new Set<RuleListener>();

  function baseline(tool: string): RiskLevel | null {
    const row = db
      .prepare("SELECT risk FROM tool_risk_levels WHERE tool = ? AND profile_id = ?")
      .get(tool, OWNER_BASELINE) as { risk: RiskLevel } | undefined;
    return row?.risk ?? null;
  }

  function ownerExplicit(tool: string): boolean {
    return db.prepare("SELECT 1 FROM tool_owner_explicit WHERE tool = ?").get(tool) !== undefined;
  }

  function standingAllowed(tool: string): boolean {
    return db.prepare("SELECT 1 FROM tool_standing_allowed WHERE tool = ?").get(tool) !== undefined;
  }

  function hasStanding(profileId: string, tool: string): boolean {
    return (
      db
        .prepare("SELECT 1 FROM tool_standing_approvals WHERE profile_id = ? AND tool = ?")
        .get(profileId, tool) !== undefined
    );
  }

  function hasStandingUnattended(profileId: string, tool: string): boolean {
    return (
      db
        .prepare(
          "SELECT 1 FROM tool_standing_approvals WHERE profile_id = ? AND tool = ? AND unattended = 1",
        )
        .get(profileId, tool) !== undefined
    );
  }

  /** The usernames of every Profile but `viewerId` with a Standing Approval for `tool`. */
  function standingProfiles(tool: string, viewerId: string): string[] {
    const rows = db
      .prepare(
        `SELECT COALESCE(p.username, s.profile_id) AS username FROM tool_standing_approvals s
         LEFT JOIN profiles p ON p.id = s.profile_id WHERE s.tool = ? AND s.profile_id != ?
         ORDER BY username`,
      )
      .all(tool, viewerId) as unknown as { username: string }[];
    return rows.map((row) => row.username);
  }

  /** The history entry that granted `profileId`'s Standing Approval for `tool` now in force. */
  function standingGrant(profileId: string, tool: string): number | undefined {
    const row = db
      .prepare(
        `SELECT id FROM rule_changes WHERE kind = 'standing_approval' AND profile_id = ? AND tool = ?
         AND to_value = 'true' ORDER BY id DESC LIMIT 1`,
      )
      .get(profileId, tool) as { id: number } | undefined;
    return row?.id;
  }

  function profileIdOf(username: string): string | undefined {
    const row = db.prepare("SELECT id FROM profiles WHERE username = ?").get(username) as
      { id: string } | undefined;
    return row?.id;
  }

  function declaredRisk(tool: string): RiskLevel {
    // A Tool nobody classified is `destructive` (glossary: Risk level).
    return catalog.get(tool)?.risk ?? "destructive";
  }

  /** The Risk level for every Profile: the Owner's baseline, else the built-in one. */
  function baselineRisk(tool: string): RiskLevel {
    return baseline(tool) ?? declaredRisk(tool);
  }

  function effectiveRisk(profileId: string, tool: string, declared: RiskLevel): RiskLevel {
    const levels = db
      .prepare(
        "SELECT profile_id, risk FROM tool_risk_levels WHERE tool = ? AND profile_id IN (?, ?)",
      )
      .all(tool, OWNER_BASELINE, profileId) as unknown as { profile_id: string; risk: RiskLevel }[];
    const base = levels.find((level) => level.profile_id === OWNER_BASELINE)?.risk ?? declared;
    const raised = levels.find((level) => level.profile_id === profileId);
    return raised === undefined ? base : stricter(base, raised.risk);
  }

  /** Tools with a stored rule, whether or not Alfred still registers them. */
  function toolsWithRules(): string[] {
    const rows = db
      .prepare(
        `SELECT tool FROM tool_risk_levels UNION SELECT tool FROM tool_owner_explicit
         UNION SELECT tool FROM tool_standing_approvals UNION SELECT tool FROM tool_standing_allowed
         ORDER BY tool`,
      )
      .all() as unknown as { tool: string }[];
    return rows.map((row) => row.tool);
  }

  function known(tool: string): boolean {
    return catalog.get(tool) !== undefined || toolsWithRules().includes(tool);
  }

  /** The stricter Risk level `profileId` set for its own calls to `tool`, if any. */
  function ownRisk(tool: string, profileId: string): RiskLevel | null {
    if (profileId === OWNER_BASELINE) return null;
    const row = db
      .prepare("SELECT risk FROM tool_risk_levels WHERE tool = ? AND profile_id = ?")
      .get(tool, profileId) as { risk: RiskLevel } | undefined;
    return row?.risk ?? null;
  }

  /** Every other Profile's stricter Risk level for `tool`, by username. */
  function profileRisks(tool: string, viewerId: string): { profile: string; risk: RiskLevel }[] {
    return db
      .prepare(
        `SELECT COALESCE(p.username, r.profile_id) AS profile, r.risk FROM tool_risk_levels r
         LEFT JOIN profiles p ON p.id = r.profile_id
         WHERE r.tool = ? AND r.profile_id NOT IN (?, ?) ORDER BY profile`,
      )
      .all(tool, OWNER_BASELINE, viewerId) as unknown as { profile: string; risk: RiskLevel }[];
  }

  function rulesOf(tool: string, viewerId: string): StoredToolRules {
    const entry = catalog.get(tool);
    const base = baseline(tool);
    const unclassified =
      entry !== undefined && catalog.isRemote(tool) && entry.fixedRisk !== true && base === null;
    const unavailableReason = catalog.unavailableReason(tool);
    return {
      tool,
      label: entry?.label ?? tool,
      available: catalog.isInstalled(tool),
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
      governed: entry === undefined || catalog.isGoverned(tool),
      ...(entry === undefined ? {} : { builtInRisk: entry.risk, source: entry.source }),
      unclassified,
      ...(unclassified && entry.suggestedRisk !== undefined
        ? { suggestedRisk: entry.suggestedRisk }
        : {}),
      baseline: base,
      ownerExplicit: ownerExplicit(tool),
      effectiveRisk: effectiveRisk(viewerId, tool, declaredRisk(tool)),
      ownRisk: ownRisk(tool, viewerId),
      profileRisks: viewerId === OWNER_ID ? profileRisks(tool, viewerId) : [],
      standingAllowed: standingAllowed(tool),
      standingApproval: hasStanding(viewerId, tool),
      standingUnattended: hasStandingUnattended(viewerId, tool),
      ...(viewerId === OWNER_ID ? { standingApprovals: standingProfiles(tool, viewerId) } : {}),
    };
  }

  const historySelect = `
    SELECT c.id, c.at, CASE WHEN c.actor_id IS NULL THEN NULL ELSE COALESCE(a.username, c.actor_id) END AS actor,
      c.tool, c.kind, CASE WHEN c.profile_id IS NULL THEN NULL ELSE COALESCE(p.username, c.profile_id) END AS profile,
      c.from_value, c.to_value, c.profile_id AS target_id
    FROM rule_changes c
    LEFT JOIN profiles a ON a.id = c.actor_id
    LEFT JOIN profiles p ON p.id = c.profile_id`;

  function toChange(row: HistoryRow): RuleChange {
    return {
      id: row.id,
      at: row.at,
      actor: row.actor,
      tool: row.tool,
      kind: row.kind,
      profile: row.profile,
      from: JSON.parse(row.from_value) as RuleValue,
      to: JSON.parse(row.to_value) as RuleValue,
    };
  }

  /** The one place a rule change is recorded. Runs inside the change's transaction. */
  function record(
    actor: RuleActor,
    tool: string,
    kind: RuleKind,
    profileId: string | null,
    from: RuleValue,
    to: RuleValue,
  ): number {
    const inserted = db
      .prepare(
        `INSERT INTO rule_changes (at, actor_id, tool, kind, profile_id, from_value, to_value)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date(now()).toISOString(),
        actor === "alfred" ? null : actor.id,
        tool,
        kind,
        profileId,
        JSON.stringify(from),
        JSON.stringify(to),
      );
    return Number(inserted.lastInsertRowid);
  }

  /** Applies `request` and returns the history row, or `undefined` when nothing changed. */
  function apply(actor: RuleActor, request: RuleChangeRequest): number | undefined {
    switch (request.kind) {
      case "risk_level": {
        ownerOnly(actor);
        const from = baseline(request.tool);
        if (from === request.risk) return undefined;
        if (request.risk === null) {
          clearRiskLevel(request.tool, OWNER_BASELINE);
        } else {
          writeRiskLevel(request.tool, request.risk, OWNER_BASELINE);
        }
        return record(actor, request.tool, "risk_level", null, from, request.risk);
      }
      case "owner_explicit": {
        ownerOnly(actor);
        const from = ownerExplicit(request.tool);
        if (from === request.required) return undefined;
        if (request.required) refuseForRead(baselineRisk(request.tool));
        writeOwnerExplicit(request.tool, request.required);
        return record(actor, request.tool, "owner_explicit", null, from, request.required);
      }
      case "profile_risk_level": {
        // Only a Profile has calls of its own to make stricter.
        if (actor === "alfred") throw new RuleChangeRefusal("rule_not_allowed");
        const from = ownRisk(request.tool, actor.id);
        if (from === request.risk) return undefined;
        if (request.risk === null) {
          clearRiskLevel(request.tool, actor.id);
        } else {
          if (RISK_ORDER[request.risk] < RISK_ORDER[baselineRisk(request.tool)]) {
            throw new RuleChangeRefusal("rule_below_baseline");
          }
          writeRiskLevel(request.tool, request.risk, actor.id);
        }
        return record(actor, request.tool, "profile_risk_level", actor.id, from, request.risk);
      }
      case "standing_allowed": {
        ownerOnly(actor);
        const from = standingAllowed(request.tool);
        if (from === request.allowed) return undefined;
        if (request.allowed) {
          refuseForRead(baselineRisk(request.tool));
          db.prepare("INSERT INTO tool_standing_allowed VALUES (?)").run(request.tool);
        } else {
          db.prepare("DELETE FROM tool_standing_allowed WHERE tool = ?").run(request.tool);
        }
        return record(actor, request.tool, "standing_allowed", null, from, request.allowed);
      }
      case "standing_approval": {
        const profileId = standingTarget(actor, request.profile, request.granted);
        if (request.granted) {
          if (!standingAllowed(request.tool)) throw new RuleChangeRefusal("rule_not_allowed");
          const risk = effectiveRisk(profileId, request.tool, declaredRisk(request.tool));
          if (risk === "destructive") throw new RuleChangeRefusal("rule_destructive_standing");
          refuseForRead(risk);
        }
        const from = hasStanding(profileId, request.tool);
        if (from === request.granted) return undefined;
        if (request.granted) {
          db.prepare(
            "INSERT INTO tool_standing_approvals (profile_id, tool, unattended) VALUES (?, ?, 0)",
          ).run(profileId, request.tool);
        } else {
          db.prepare("DELETE FROM tool_standing_approvals WHERE profile_id = ? AND tool = ?").run(
            profileId,
            request.tool,
          );
        }
        return record(actor, request.tool, "standing_approval", profileId, from, request.granted);
      }
      case "standing_unattended": {
        if (actor === "alfred") throw new RuleChangeRefusal("rule_not_allowed");
        const from = hasStandingUnattended(actor.id, request.tool);
        if (from === request.allowed) return undefined;
        if (!hasStanding(actor.id, request.tool)) {
          throw new RuleChangeRefusal("rule_not_allowed");
        }
        if (request.allowed) {
          if (!standingAllowed(request.tool)) throw new RuleChangeRefusal("rule_not_allowed");
          const risk = effectiveRisk(actor.id, request.tool, declaredRisk(request.tool));
          if (risk === "destructive") throw new RuleChangeRefusal("rule_destructive_standing");
          refuseForRead(risk);
        }
        db.prepare(
          "UPDATE tool_standing_approvals SET unattended = ? WHERE profile_id = ? AND tool = ?",
        ).run(request.allowed ? 1 : 0, actor.id, request.tool);
        return record(actor, request.tool, "standing_unattended", actor.id, from, request.allowed);
      }
    }
  }

  /** A `read` call never asks, so there is nothing to ask the Owner for or consent to in advance. */
  function refuseForRead(risk: RiskLevel): void {
    if (risk === "read") throw new RuleChangeRefusal("rule_read_tool");
  }

  function ownerOnly(actor: RuleActor): void {
    if (actor !== "alfred" && !actor.owner) throw new RuleChangeRefusal("rule_owner_only");
  }

  /**
   * Whose Standing Approval a change touches: the actor's own, or, named by username, another
   * Profile's. Only the Owner (or Alfred) may touch another Profile's, and only to revoke it:
   * consent stays with the Profile whose Agent acts.
   */
  function standingTarget(
    actor: RuleActor,
    username: string | undefined,
    granted: boolean,
  ): string {
    const actorId = actor === "alfred" ? undefined : actor.id;
    const profileId = username === undefined ? actorId : profileIdOf(username);
    if (profileId === undefined) throw new RuleChangeRefusal("invalid_rule_change");
    if (profileId === actorId) return profileId;
    ownerOnly(actor);
    if (granted) throw new RuleChangeRefusal("rule_not_allowed");
    return profileId;
  }

  function writeRiskLevel(tool: string, risk: RiskLevel, profileId: string): void {
    db.prepare(
      "INSERT INTO tool_risk_levels VALUES (?, ?, ?) ON CONFLICT(tool, profile_id) DO UPDATE SET risk = excluded.risk",
    ).run(tool, profileId, risk);
  }

  function clearRiskLevel(tool: string, profileId: string): void {
    db.prepare("DELETE FROM tool_risk_levels WHERE tool = ? AND profile_id = ?").run(
      tool,
      profileId,
    );
  }

  function writeOwnerExplicit(tool: string, required: boolean): void {
    if (required) db.prepare("INSERT OR IGNORE INTO tool_owner_explicit VALUES (?)").run(tool);
    else db.prepare("DELETE FROM tool_owner_explicit WHERE tool = ?").run(tool);
  }

  /** Called only after the change is committed. A failing listener never undoes or hides it. */
  function announce(change: RuleChange, profileId: string | null): void {
    for (const listener of [...listeners]) {
      try {
        listener(change, profileId);
      } catch {
        // A view that fails to update catches up when it next reads the rules.
      }
    }
  }

  /** Checks, applies and records `request` inside the caller's transaction. */
  function applyChange(actor: RuleActor, request: RuleChangeRequest): number | undefined {
    if (!known(request.tool)) throw new RuleChangeRefusal("rule_unknown_tool");
    if (catalog.get(request.tool) !== undefined && !catalog.isGoverned(request.tool)) {
      throw new RuleChangeRefusal("rule_not_governed");
    }
    return apply(actor, request);
  }

  function announceRecorded(recorded: number | undefined): void {
    if (recorded === undefined) return;
    const row = db.prepare(`${historySelect} WHERE c.id = ?`).get(recorded) as unknown as
      HistoryRow | undefined;
    if (row !== undefined) announce(toChange(row), row.target_id);
  }

  /**
   * Change one rule as `actor`, record it in the history and announce it. A change that leaves the
   * rule as it was records nothing. Never settles a waiting Approval: the gate reads the rules in
   * force when each call runs. Returns the Tool's rules as `actor` now sees them.
   */
  function change(actor: RuleActor, request: RuleChangeRequest): StoredToolRules {
    db.exec("BEGIN IMMEDIATE");
    let recorded: number | undefined;
    try {
      recorded = applyChange(actor, request);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    announceRecorded(recorded);
    return rulesOf(request.tool, actor === "alfred" ? OWNER_ID : actor.id);
  }

  return {
    /** Every Tool Alfred knows, then Tools that keep rules but are no longer registered. */
    toolRules(viewerId: string): StoredToolRules[] {
      const registered = catalog.all().map((tool) => tool.name);
      const unavailable = toolsWithRules().filter((tool) => catalog.get(tool) === undefined);
      return [...registered, ...unavailable].map((tool) => rulesOf(tool, viewerId));
    },

    change,

    /**
     * Sets, as the Owner's baseline, the suggested Risk level of each Tool of the remote Connector
     * named `connector` that has no baseline yet and has a suggestion. Each goes through `change`, so
     * each is recorded in the history. Owner only. Returns the changed Tools' rules.
     */
    acceptSuggestedLevels(actor: RuleActor, connector: string): StoredToolRules[] {
      ownerOnly(actor);
      const accepted: StoredToolRules[] = [];
      for (const tool of catalog.all()) {
        if (!catalog.isRemote(tool.name) || tool.source.name !== connector) continue;
        if (tool.suggestedRisk === undefined || baseline(tool.name) !== null) continue;
        accepted.push(
          change(actor, { kind: "risk_level", tool: tool.name, risk: tool.suggestedRisk }),
        );
      }
      return accepted;
    },

    /**
     * Grants `profileId`'s own Standing Approval for `tool` inside the caller's transaction, so it
     * commits or rolls back with whatever else the caller records (an Approval answered with "allow
     * from now on"). Refuses, like `change`, where the rules don't allow it, and while Owner
     * explicit Approval is on for the Tool, since the grant would never apply. Returns the history
     * entry to pass to `announceRecorded` once the transaction commits, or `undefined` when the
     * Profile already had it.
     */
    grantStandingWithin: (profileId: string, tool: string): number | undefined => {
      if (ownerExplicit(tool)) throw new RuleChangeRefusal("rule_not_allowed");
      return applyChange(
        { id: profileId, owner: profileId === OWNER_ID },
        { kind: "standing_approval", tool, granted: true },
      );
    },

    /**
     * Records, inside the caller's transaction, a change Alfred made to rules kept outside these
     * tables, such as a migration dropping a Shopping List setting. Returns the history entry.
     */
    recordAlfredChange: (
      tool: string,
      kind: RuleKind,
      profileId: string | null,
      from: RuleValue,
      to: RuleValue,
    ): number => record("alfred", tool, kind, profileId, from, to),

    /** Announces a change recorded inside a caller's transaction, once it is committed. */
    announceRecorded,

    /**
     * Recorded rule changes, oldest first: every one for the Owner, or for another `viewer` only
     * those that affect its calls (rules for every Profile and rules for that Profile).
     */
    history(viewer?: { id: string; owner: boolean }): RuleChange[] {
      const rows = (viewer === undefined || viewer.owner
        ? db.prepare(`${historySelect} ORDER BY c.id`).all()
        : db
            .prepare(
              `${historySelect} WHERE c.profile_id IS NULL OR c.profile_id = ? ORDER BY c.id`,
            )
            .all(viewer.id)) as unknown as HistoryRow[];
      return rows.map(toChange);
    },

    /** Listen to every recorded rule change, such as to update open clients. Returns `stop`. */
    subscribeRules(listener: RuleListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * Records a call a Standing Approval let through, once per call however often its gate reruns.
     * The record outlives the Standing Approval.
     */
    recordStandingCall(call: StandingCallRecord): void {
      db.prepare(
        `INSERT OR IGNORE INTO standing_calls
           SELECT ?, ?, ?, ?, COALESCE(
             (SELECT name FROM agent_appearances WHERE profile_id = ? AND agent_id = ?), ?
           ), ?, ?`,
      ).run(
        call.callKey,
        new Date(now()).toISOString(),
        call.profileId,
        call.tool,
        call.profileId,
        call.agentId,
        call.agentName,
        call.threadId,
        call.grantChangeId,
      );
    },

    /** Calls Standing Approvals let through, oldest first: all for the Owner, else the viewer's. */
    standingCalls(viewer: { id: string; owner: boolean }): StandingCall[] {
      const rows = db
        .prepare(
          `SELECT s.at, s.tool, COALESCE(p.username, s.profile_id) AS profile,
             s.agent_name AS agentName, s.thread_id AS threadId, s.grant_change_id AS grantChangeId
           FROM standing_calls s LEFT JOIN profiles p ON p.id = s.profile_id
           WHERE ? OR s.profile_id = ? ORDER BY s.rowid`,
        )
        .all(viewer.owner ? 1 : 0, viewer.id) as unknown as StandingCall[];
      return rows.map((row) => ({ ...row }));
    },

    /**
     * Decides, when the call runs, whether `profileId`'s call to `tool` needs an Approval and from
     * whom. The Owner's explicit rule always asks the Owner. A Standing Approval covers a `write`
     * call only while the Owner allows Standing Approval for the Tool, and in unattended runs
     * (Triggers and Follow-ups) only when the Profile enabled that option. A `destructive` call
     * always asks, and no Standing Approval covers it.
     */
    route(profileId: string, tool: string, declared: RiskLevel, unattended = false): ApprovalRoute {
      const risk = effectiveRisk(profileId, tool, declared);
      if (risk === "read") return { ask: false };
      if (ownerExplicit(tool)) return { ask: true, risk, deciderId: OWNER_ID };
      if (
        risk === "write" &&
        standingAllowed(tool) &&
        hasStanding(profileId, tool) &&
        (!unattended || hasStandingUnattended(profileId, tool))
      ) {
        const grant = standingGrant(profileId, tool);
        return grant === undefined ? { ask: false } : { ask: false, standing: grant };
      }
      return { ask: true, risk, deciderId: profileId };
    },
  };
}

export type ApprovalRules = ReturnType<typeof createApprovalRules>;
