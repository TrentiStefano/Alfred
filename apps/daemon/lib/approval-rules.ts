import type { DatabaseSync } from "node:sqlite";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type {
  ApprovalRisk,
  RuleChange,
  RuleChangeRefusalCode,
  RuleChangeRequest,
  RuleKind,
  RuleValue,
  ToolRules,
} from "@alfred/protocol";
import { TOOL_CATALOG, catalogTool } from "./tool-catalog.ts";

/**
 * What a Tool call needs before it runs, decided when the call reaches its gate: nothing, or an
 * Approval at the effective Risk level from `deciderId`.
 */
export type ApprovalRoute = { ask: false } | { ask: true; risk: ApprovalRisk; deciderId: string };

export const RISK_ORDER: Record<RiskLevel, number> = { read: 0, write: 1, destructive: 2 };

function stricter(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

/** Where the Owner's baseline for a Tool is kept, beside each Profile's own raises. */
const OWNER_BASELINE = "";

/** The Owner's Profile id. */
const OWNER_ID = "owner";

/** Who changes a rule: a signed-in Profile, or Alfred itself (a migration or system change). */
export type RuleActor = { id: string; owner: boolean } | "alfred";

const REFUSAL_MESSAGES: Record<RuleChangeRefusalCode, string> = {
  invalid_rule_change: "This rule change is not valid.",
  rule_not_allowed: "The Owner hasn't allowed this change.",
  rule_owner_only: "Only the Owner can change this rule.",
  rule_below_baseline: "A Profile can't make a Tool less strict than the Owner's baseline.",
  rule_destructive_standing: "Destructive calls always ask, so no Standing Approval covers them.",
  rule_unknown_tool: "Alfred doesn't know this Tool.",
};

/** Why a rule change was refused, mapped onto the protocol's refusal codes. */
export class RuleChangeRefusal extends Error {
  readonly code: RuleChangeRefusalCode;

  constructor(code: RuleChangeRefusalCode) {
    super(REFUSAL_MESSAGES[code]);
    this.code = code;
  }
}

/**
 * Receives each recorded rule change after it is committed, with the id of the Profile it applies
 * to, or `null` when it applies to the whole household.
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
export function createApprovalRules(db: DatabaseSync, now: () => number) {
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
      PRIMARY KEY (profile_id, tool)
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
         UNION SELECT tool FROM tool_standing_approvals ORDER BY tool`,
      )
      .all() as unknown as { tool: string }[];
    return rows.map((row) => row.tool);
  }

  function known(tool: string): boolean {
    return catalogTool(tool) !== undefined || toolsWithRules().includes(tool);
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

  function rulesOf(tool: string, viewerId: string): ToolRules {
    const entry = catalogTool(tool);
    return {
      tool,
      label: entry?.label ?? tool,
      available: entry !== undefined,
      ...(entry === undefined ? {} : { builtInRisk: entry.risk, source: entry.source }),
      baseline: baseline(tool),
      ownerExplicit: ownerExplicit(tool),
      // A Tool nobody classified is `destructive` (glossary: Risk level).
      effectiveRisk: effectiveRisk(viewerId, tool, entry?.risk ?? "destructive"),
      ownRisk: ownRisk(tool, viewerId),
      profileRisks: viewerId === OWNER_ID ? profileRisks(tool, viewerId) : [],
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
        const from = baseline(request.tool);
        if (from === request.risk) return undefined;
        if (request.risk === null) {
          db.prepare("DELETE FROM tool_risk_levels WHERE tool = ? AND profile_id = ?").run(
            request.tool,
            OWNER_BASELINE,
          );
        } else {
          writeRiskLevel(request.tool, request.risk, OWNER_BASELINE);
        }
        return record(actor, request.tool, "risk_level", null, from, request.risk);
      }
      case "owner_explicit": {
        const from = ownerExplicit(request.tool);
        if (from === request.required) return undefined;
        writeOwnerExplicit(request.tool, request.required);
        return record(actor, request.tool, "owner_explicit", null, from, request.required);
      }
      case "profile_risk_level": {
        // Only a Profile has calls of its own to make stricter.
        if (actor === "alfred") throw new RuleChangeRefusal("rule_not_allowed");
        const from = ownRisk(request.tool, actor.id);
        if (from === request.risk) return undefined;
        if (request.risk === null) {
          db.prepare("DELETE FROM tool_risk_levels WHERE tool = ? AND profile_id = ?").run(
            request.tool,
            actor.id,
          );
        } else {
          const floor = baseline(request.tool) ?? catalogTool(request.tool)?.risk ?? "destructive";
          if (RISK_ORDER[request.risk] < RISK_ORDER[floor]) {
            throw new RuleChangeRefusal("rule_below_baseline");
          }
          writeRiskLevel(request.tool, request.risk, actor.id);
        }
        return record(actor, request.tool, "profile_risk_level", actor.id, from, request.risk);
      }
    }
  }

  function writeRiskLevel(tool: string, risk: RiskLevel, profileId: string): void {
    db.prepare(
      "INSERT INTO tool_risk_levels VALUES (?, ?, ?) ON CONFLICT(tool, profile_id) DO UPDATE SET risk = excluded.risk",
    ).run(tool, profileId, risk);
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

  return {
    /** Every Tool Alfred knows, then Tools that keep rules but are no longer registered. */
    toolRules(viewerId: string): ToolRules[] {
      const registered = TOOL_CATALOG.map((tool) => tool.name);
      const unavailable = toolsWithRules().filter((tool) => catalogTool(tool) === undefined);
      return [...registered, ...unavailable].map((tool) => rulesOf(tool, viewerId));
    },

    /**
     * Change one rule as `actor`, record it in the history and announce it. A change that leaves the
     * rule as it was records nothing. Never settles a waiting Approval: the gate reads the rules in
     * force when each call runs. Returns the Tool's rules as `actor` now sees them.
     */
    change(actor: RuleActor, request: RuleChangeRequest): ToolRules {
      // A Profile may change only the rules for its own calls.
      const ownRule = request.kind === "profile_risk_level";
      if (actor !== "alfred" && !actor.owner && !ownRule) {
        throw new RuleChangeRefusal("rule_owner_only");
      }
      db.exec("BEGIN IMMEDIATE");
      let recorded: number | undefined;
      try {
        if (!known(request.tool)) throw new RuleChangeRefusal("rule_unknown_tool");
        recorded = apply(actor, request);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (recorded !== undefined) {
        const row = db.prepare(`${historySelect} WHERE c.id = ?`).get(recorded) as unknown as
          HistoryRow | undefined;
        if (row !== undefined) announce(toChange(row), row.target_id);
      }
      return rulesOf(request.tool, actor === "alfred" ? OWNER_ID : actor.id);
    },

    /**
     * Recorded rule changes, oldest first: every one for the Owner, or for another `viewer` only
     * those that affect its calls (household rules and rules for that Profile).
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
     * Writes a Profile's Standing Approval without recording it. Only routing tests call this until
     * a Profile can grant one through `change`.
     */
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
      if (ownerExplicit(tool)) return { ask: true, risk, deciderId: OWNER_ID };
      const standing =
        db
          .prepare("SELECT 1 FROM tool_standing_approvals WHERE profile_id = ? AND tool = ?")
          .get(profileId, tool) !== undefined;
      if (risk === "write" && standing) return { ask: false };
      return { ask: true, risk, deciderId: profileId };
    },
  };
}

export type ApprovalRules = ReturnType<typeof createApprovalRules>;
