import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RiskLevel } from "@alfred/plugin-sdk";
import {
  DEFAULT_MAIN_AGENT_NAME,
  type ActionPreference,
  type ActionPreferenceChoice,
  type ActionPreferenceMode,
  type ActionPreferenceScope,
  type ActionTarget,
  type ApprovalPolicy,
  type ApprovalRisk,
  type EffectiveRuleSource,
  type EffectiveRuleSummary,
  type RuleChange,
  type RuleChangeChannel,
  type RuleChangeRefusalCode,
  type RuleChangeRequest,
  type RuleKind,
  type RuleValue,
  type StandingCall,
  type ToolRules,
  type ToolSource,
} from "@alfred/protocol";
import type { ToolCatalog } from "./tool-catalog.ts";
import { MAIN_AGENT_ID, OWNER_ID, type AgentOrigin } from "./agent-config.ts";

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** Keys checked in priority order to extract a call's stable target identifier. */
const TARGET_ID_KEYS = [
  "entity_id",
  "entityId",
  "document_id",
  "documentId",
  "event_id",
  "eventId",
  "todo_id",
  "todoId",
  "contact_id",
  "contactId",
  "calendar_id",
  "calendarId",
  "list_id",
  "listId",
  "trigger_id",
  "triggerId",
  "attachment_id",
  "attachmentId",
  "target_id",
  "targetId",
  "resource_id",
  "resourceId",
  "object_id",
  "objectId",
  "id",
  "uid",
  "href",
  "uri",
  "url",
  "path",
  "file_path",
  "filePath",
  "documents",
  "target",
  "resource",
  "list",
  "calendar",
  "addressbook",
  "device",
] as const;

export function canonicalJson(value: unknown): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, canonicalJson(record[key])]),
    );
  }
  if (typeof value === "bigint") return value.toString();
  return null;
}

function isNonEmptyTarget(value: Json): boolean {
  if (value === null || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Extracts a stable target identifier and material argument conditions from a call's arguments.
 * Never widens scope: every non-target argument remains in `conditions`.
 */
export function extractTargetAndConditions(args: Record<string, unknown>): {
  target: ActionTarget | null;
  conditions: Record<string, Json>;
} {
  const normalized = canonicalJson(args);
  const record =
    normalized !== null && typeof normalized === "object" && !Array.isArray(normalized)
      ? normalized
      : {};
  let targetKey: string | undefined;
  for (const candidate of TARGET_ID_KEYS) {
    if (Object.hasOwn(record, candidate)) {
      const value = record[candidate];
      if (value !== undefined && isNonEmptyTarget(value)) {
        targetKey = candidate;
        break;
      }
    }
  }
  const target: ActionTarget | null =
    targetKey === undefined ? null : { key: targetKey, value: record[targetKey] ?? null };
  const conditions: Record<string, Json> = {};
  for (const key of Object.keys(record).sort()) {
    if (key === targetKey) continue;
    const value = record[key];
    if (value !== undefined) conditions[key] = value;
  }
  return { target, conditions };
}

export function scopeKeyOf(scope: {
  agentId: string;
  tool: string;
  target: ActionTarget | null;
  conditions: Record<string, Json>;
}): string {
  const payload = canonicalJson({
    agentId: scope.agentId,
    tool: scope.tool,
    target: scope.target,
    conditions: scope.conditions,
  });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/** Optional call context used by `route` to match scoped individual action preferences. */
export interface ApprovalRouteContext {
  agentId?: string;
  arguments?: Record<string, unknown>;
}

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
  channel: RuleChangeChannel | null;
  scope_json: string | null;
}

interface ActionPreferenceRow {
  id: string;
  profile_id: string;
  agent_id: string;
  source_kind: "module" | "connector" | null;
  source_name: string | null;
  tool: string;
  scope_key: string;
  target_key: string | null;
  target_value: string | null;
  conditions: string;
  preference: ActionPreferenceMode;
  unattended: number;
  expires_at: string | null;
  grant_change_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface ActionPreferenceDecisionInput {
  profileId: string;
  agentId: string;
  agentName: string;
  tool: string;
  toolLabel: string;
  declared: RiskLevel;
  arguments: Record<string, unknown>;
  choice: ActionPreferenceChoice;
  unattended?: boolean | undefined;
  expiresAt?: string | null | undefined;
  channel?: RuleChangeChannel | undefined;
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
      to_value TEXT NOT NULL,
      channel TEXT,
      scope_json TEXT
    );
    CREATE TABLE IF NOT EXISTS action_preferences (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      source_kind TEXT,
      source_name TEXT,
      tool TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      target_key TEXT,
      target_value TEXT,
      conditions TEXT NOT NULL,
      preference TEXT NOT NULL CHECK (preference IN ('remember', 'always_ask')),
      unattended INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      grant_change_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (profile_id, scope_key)
    );
    CREATE INDEX IF NOT EXISTS action_preferences_lookup
      ON action_preferences (profile_id, tool, agent_id);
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
  const historyColumns = new Set(
    (
      db.prepare("PRAGMA table_info(rule_changes)").all() as unknown as {
        name: string;
      }[]
    ).map((column) => column.name),
  );
  if (!historyColumns.has("channel")) {
    db.exec("ALTER TABLE rule_changes ADD COLUMN channel TEXT");
  }
  if (!historyColumns.has("scope_json")) {
    db.exec("ALTER TABLE rule_changes ADD COLUMN scope_json TEXT");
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
         UNION SELECT tool FROM action_preferences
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
      c.from_value, c.to_value, c.profile_id AS target_id, c.channel, c.scope_json
    FROM rule_changes c
    LEFT JOIN profiles a ON a.id = c.actor_id
    LEFT JOIN profiles p ON p.id = c.profile_id`;

  function toChange(row: HistoryRow): RuleChange {
    const scope =
      row.scope_json === null ? undefined : (JSON.parse(row.scope_json) as ActionPreferenceScope);
    return {
      id: row.id,
      at: row.at,
      actor: row.actor,
      tool: row.tool,
      kind: row.kind,
      profile: row.profile,
      from: JSON.parse(row.from_value) as RuleValue,
      to: JSON.parse(row.to_value) as RuleValue,
      ...(row.channel === null ? {} : { channel: row.channel }),
      ...(scope === undefined ? {} : { scope }),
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
    scope?: ActionPreferenceScope,
    channel?: RuleChangeChannel,
  ): number {
    const effectiveChannel: RuleChangeChannel = channel ?? (actor === "alfred" ? "system" : "ui");
    const inserted = db
      .prepare(
        `INSERT INTO rule_changes (at, actor_id, tool, kind, profile_id, from_value, to_value, channel, scope_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        new Date(now()).toISOString(),
        actor === "alfred" ? null : actor.id,
        tool,
        kind,
        profileId,
        JSON.stringify(from),
        JSON.stringify(to),
        effectiveChannel,
        scope === undefined ? null : JSON.stringify(scope),
      );
    return Number(inserted.lastInsertRowid);
  }

  function usernameOf(profileId: string): string {
    const row = db.prepare("SELECT username FROM profiles WHERE id = ?").get(profileId) as
      { username: string } | undefined;
    return row?.username ?? profileId;
  }

  function agentNameOf(profileId: string, agentId: string): string {
    const row = db
      .prepare("SELECT name FROM agent_appearances WHERE profile_id = ? AND agent_id = ?")
      .get(profileId, agentId) as { name: string } | undefined;
    if (row !== undefined) return row.name;
    return agentId === MAIN_AGENT_ID ? DEFAULT_MAIN_AGENT_NAME : agentId;
  }

  function isPreferenceExpired(row: Pick<ActionPreferenceRow, "expires_at">): boolean {
    return row.expires_at !== null && Date.parse(row.expires_at) <= now();
  }

  function sourceOfTool(tool: string, fallback?: ToolSource): ToolSource | undefined {
    return catalog.get(tool)?.source ?? fallback;
  }

  function scopeOfRow(row: ActionPreferenceRow): ActionPreferenceScope {
    const entry = catalog.get(row.tool);
    const source =
      entry?.source ??
      (row.source_kind !== null && row.source_name !== null
        ? { kind: row.source_kind, name: row.source_name }
        : undefined);
    const target: ActionTarget | null =
      row.target_key === null || row.target_value === null
        ? null
        : { key: row.target_key, value: JSON.parse(row.target_value) as Json };
    return {
      agentId: row.agent_id,
      agentName: agentNameOf(row.profile_id, row.agent_id),
      ...(source === undefined ? {} : { source }),
      tool: row.tool,
      toolLabel: entry?.label ?? row.tool,
      target,
      conditions: JSON.parse(row.conditions) as Record<string, Json>,
    };
  }

  function buildScope(params: {
    profileId: string;
    agentId: string;
    agentName?: string;
    tool: string;
    toolLabel?: string;
    target: ActionTarget | null;
    conditions: Record<string, Json>;
    fallbackSource?: ToolSource;
  }): ActionPreferenceScope {
    const entry = catalog.get(params.tool);
    const source = sourceOfTool(params.tool, params.fallbackSource);
    return {
      agentId: params.agentId,
      agentName: params.agentName ?? agentNameOf(params.profileId, params.agentId),
      ...(source === undefined ? {} : { source }),
      tool: params.tool,
      toolLabel: params.toolLabel ?? entry?.label ?? params.tool,
      target: params.target,
      conditions: params.conditions,
    };
  }

  function findExactPreference(
    profileId: string,
    scopeKey: string,
  ): ActionPreferenceRow | undefined {
    return db
      .prepare("SELECT * FROM action_preferences WHERE profile_id = ? AND scope_key = ?")
      .get(profileId, scopeKey) as unknown as ActionPreferenceRow | undefined;
  }

  function findPreferenceById(id: string): ActionPreferenceRow | undefined {
    return db.prepare("SELECT * FROM action_preferences WHERE id = ?").get(id) as unknown as
      ActionPreferenceRow | undefined;
  }

  function matchesAlwaysAskRow(row: ActionPreferenceRow, args: Record<string, unknown>): boolean {
    if (isPreferenceExpired(row)) return false;
    if (row.target_key !== null) {
      if (!Object.hasOwn(args, row.target_key)) return false;
      if (JSON.stringify(canonicalJson(args[row.target_key])) !== row.target_value) return false;
    }
    const conditions = JSON.parse(row.conditions) as Record<string, Json>;
    for (const [key, expected] of Object.entries(conditions)) {
      if (!Object.hasOwn(args, key)) return false;
      if (JSON.stringify(canonicalJson(args[key])) !== JSON.stringify(expected)) return false;
    }
    return true;
  }

  function findMatchingAlwaysAsk(
    profileId: string,
    tool: string,
    agentId: string,
    args: Record<string, unknown>,
  ): ActionPreferenceRow | undefined {
    const rows = db
      .prepare(
        `SELECT * FROM action_preferences
         WHERE profile_id = ? AND tool = ? AND agent_id = ? AND preference = 'always_ask'
         ORDER BY updated_at DESC, id DESC`,
      )
      .all(profileId, tool, agentId) as unknown as ActionPreferenceRow[];
    return rows.find((row) => matchesAlwaysAskRow(row, args));
  }

  function findMatchingScopedStanding(
    profileId: string,
    tool: string,
    agentId: string,
    args: Record<string, unknown>,
    unattended: boolean,
  ): ActionPreferenceRow | undefined {
    const { target, conditions } = extractTargetAndConditions(args);
    const key = scopeKeyOf({ agentId, tool, target, conditions });
    const row = db
      .prepare(
        "SELECT * FROM action_preferences WHERE profile_id = ? AND scope_key = ? AND preference = 'remember'",
      )
      .get(profileId, key) as unknown as ActionPreferenceRow | undefined;
    if (row === undefined || isPreferenceExpired(row)) return undefined;
    if (unattended && row.unattended !== 1) return undefined;
    return row;
  }

  function computeDefaultRule(
    profileId: string,
    tool: string,
    declared: RiskLevel,
    unattended: boolean,
  ): EffectiveRuleSummary {
    const risk = effectiveRisk(profileId, tool, declared);
    const base = baseline(tool) ?? declared;
    const own = ownRisk(tool, profileId);
    const raisedByProfile = own !== null && RISK_ORDER[own] > RISK_ORDER[base];
    const riskSource: EffectiveRuleSource = raisedByProfile ? "profile_risk" : "owner_baseline";
    if (risk === "read") {
      return { effect: "allow", risk, source: riskSource, passwordRequired: false };
    }
    if (ownerExplicit(tool)) {
      return {
        effect: "ask_owner",
        risk,
        source: "owner_explicit",
        passwordRequired: risk === "destructive",
      };
    }
    if (risk === "destructive") {
      return { effect: "ask", risk, source: riskSource, passwordRequired: true };
    }
    if (
      standingAllowed(tool) &&
      hasStanding(profileId, tool) &&
      (!unattended || hasStandingUnattended(profileId, tool))
    ) {
      return { effect: "allow", risk, source: "broader_standing", passwordRequired: false };
    }
    return { effect: "ask", risk, source: riskSource, passwordRequired: false };
  }

  function computeEffectiveRuleFromMatches(
    profileId: string,
    tool: string,
    declared: RiskLevel,
    unattended: boolean,
    alwaysAskMatch: ActionPreferenceRow | undefined,
    scopedStandingMatch: ActionPreferenceRow | undefined,
  ): EffectiveRuleSummary {
    const baseRule = computeDefaultRule(profileId, tool, declared, unattended);
    if (baseRule.risk !== "write" || baseRule.effect === "ask_owner") return baseRule;
    if (alwaysAskMatch !== undefined) {
      return { effect: "ask", risk: "write", source: "always_ask", passwordRequired: false };
    }
    if (scopedStandingMatch !== undefined && standingAllowed(tool)) {
      return { effect: "allow", risk: "write", source: "scoped_standing", passwordRequired: false };
    }
    return baseRule;
  }

  function toActionPreference(row: ActionPreferenceRow, viewerId: string): ActionPreference {
    const declared = declaredRisk(row.tool);
    const expired = isPreferenceExpired(row);
    const defaultRule = computeDefaultRule(row.profile_id, row.tool, declared, false);
    const effectiveRule = computeEffectiveRuleFromMatches(
      row.profile_id,
      row.tool,
      declared,
      false,
      row.preference === "always_ask" && !expired ? row : undefined,
      row.preference === "remember" && !expired ? row : undefined,
    );
    return {
      id: row.id,
      profile: usernameOf(row.profile_id),
      own: row.profile_id === viewerId,
      scopeKey: row.scope_key,
      scope: scopeOfRow(row),
      mode: row.preference,
      unattended: row.unattended === 1,
      expiresAt: row.expires_at,
      expired,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      effectiveRule,
      defaultRule,
    };
  }

  function validatePreferenceRemember(
    profileId: string,
    tool: string,
    declared: RiskLevel,
    expiresAt: string | null | undefined,
  ): void {
    if (ownerExplicit(tool)) throw new RuleChangeRefusal("rule_not_allowed");
    if (!standingAllowed(tool)) throw new RuleChangeRefusal("rule_not_allowed");
    const risk = effectiveRisk(profileId, tool, declared);
    if (risk === "destructive") throw new RuleChangeRefusal("rule_destructive_standing");
    refuseForRead(risk);
    if (expiresAt !== undefined && expiresAt !== null) {
      const ts = Date.parse(expiresAt);
      if (Number.isNaN(ts) || ts <= now()) {
        throw new RuleChangeRefusal("invalid_rule_change");
      }
    }
  }

  /**
   * Upserts or removes an individual action preference inside the caller's transaction.
   * Returns every recorded `rule_changes` id (up to two when `remember` also sets `unattended`).
   */
  function writeActionPreference(params: {
    actor: RuleActor;
    profileId: string;
    scope: ActionPreferenceScope;
    declared: RiskLevel;
    choice: ActionPreferenceChoice;
    unattended?: boolean | undefined;
    expiresAt?: string | null | undefined;
    existingRow?: ActionPreferenceRow | undefined;
    channel?: RuleChangeChannel | undefined;
  }): { recorded: number[]; preferenceId?: string } {
    const scopeKey = scopeKeyOf({
      agentId: params.scope.agentId,
      tool: params.scope.tool,
      target: params.scope.target,
      conditions: params.scope.conditions,
    });
    const existing = params.existingRow ?? findExactPreference(params.profileId, scopeKey);
    const actorId = params.actor === "alfred" ? undefined : params.actor.id;

    if (params.choice === "use_default") {
      if (existing === undefined) return { recorded: [] };
      if (actorId !== undefined && actorId !== params.profileId) {
        ownerOnly(params.actor);
        if (existing.preference !== "remember") {
          throw new RuleChangeRefusal("rule_not_allowed");
        }
      }
      db.prepare("DELETE FROM action_preferences WHERE id = ?").run(existing.id);
      const recorded = [
        record(
          params.actor,
          params.scope.tool,
          "action_preference",
          params.profileId,
          existing.preference,
          null,
          params.scope,
          params.channel,
        ),
      ];
      return { recorded };
    }

    if (actorId !== undefined && actorId !== params.profileId) {
      throw new RuleChangeRefusal("rule_not_allowed");
    }

    const risk = effectiveRisk(params.profileId, params.scope.tool, params.declared);
    refuseForRead(risk);

    if (params.choice === "remember") {
      validatePreferenceRemember(
        params.profileId,
        params.scope.tool,
        params.declared,
        params.expiresAt,
      );
    }

    const nowIso = new Date(now()).toISOString();
    const targetMode: ActionPreferenceMode = params.choice;
    const nextUnattended = targetMode === "remember" && params.unattended === true ? 1 : 0;
    const nextExpiresAt =
      targetMode === "remember" ? (params.expiresAt ?? existing?.expires_at ?? null) : null;
    const prevMode: RuleValue = existing?.preference ?? null;
    const prevUnattended = existing?.unattended === 1;
    const sameMode = existing?.preference === targetMode;
    const sameExpires = (existing?.expires_at ?? null) === nextExpiresAt;
    const sameUnattended = prevUnattended === (nextUnattended === 1);
    if (sameMode && sameExpires && sameUnattended) {
      return { recorded: [], preferenceId: existing.id };
    }

    const prefId = existing?.id ?? `apref-${randomUUID()}`;
    const recorded: number[] = [];
    let grantChangeId: number | null =
      targetMode === "remember" ? (existing?.grant_change_id ?? null) : null;

    if (!sameMode || targetMode === "remember") {
      const changeId = record(
        params.actor,
        params.scope.tool,
        "action_preference",
        params.profileId,
        prevMode,
        targetMode,
        params.scope,
        params.channel,
      );
      recorded.push(changeId);
      if (targetMode === "remember") grantChangeId = changeId;
    }

    if (targetMode === "remember" && nextUnattended === 1 && !prevUnattended) {
      recorded.push(
        record(
          params.actor,
          params.scope.tool,
          "action_preference_unattended",
          params.profileId,
          false,
          true,
          params.scope,
          params.channel,
        ),
      );
    }

    const targetKey = params.scope.target?.key ?? null;
    const targetValue =
      params.scope.target === null
        ? null
        : JSON.stringify(canonicalJson(params.scope.target.value));
    const conditionsJson = JSON.stringify(canonicalJson(params.scope.conditions));
    const source = params.scope.source;

    if (existing === undefined) {
      db.prepare(
        `INSERT INTO action_preferences
           (id, profile_id, agent_id, source_kind, source_name, tool, scope_key,
            target_key, target_value, conditions, preference, unattended, expires_at,
            grant_change_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        prefId,
        params.profileId,
        params.scope.agentId,
        source?.kind ?? null,
        source?.name ?? null,
        params.scope.tool,
        scopeKey,
        targetKey,
        targetValue,
        conditionsJson,
        targetMode,
        nextUnattended,
        nextExpiresAt,
        grantChangeId,
        nowIso,
        nowIso,
      );
    } else {
      db.prepare(
        `UPDATE action_preferences
         SET source_kind = COALESCE(?, source_kind),
             source_name = COALESCE(?, source_name),
             preference = ?,
             unattended = ?,
             expires_at = ?,
             grant_change_id = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        source?.kind ?? null,
        source?.name ?? null,
        targetMode,
        nextUnattended,
        nextExpiresAt,
        grantChangeId,
        nowIso,
        prefId,
      );
    }
    return { recorded, preferenceId: prefId };
  }

  /** Applies `request` and returns the history row, or `undefined` when nothing changed. */
  function apply(
    actor: RuleActor,
    request: RuleChangeRequest,
    channel?: RuleChangeChannel,
  ): number | undefined {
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
        return record(
          actor,
          request.tool,
          "risk_level",
          null,
          from,
          request.risk,
          undefined,
          channel,
        );
      }
      case "owner_explicit": {
        ownerOnly(actor);
        const from = ownerExplicit(request.tool);
        if (from === request.required) return undefined;
        if (request.required) refuseForRead(baselineRisk(request.tool));
        writeOwnerExplicit(request.tool, request.required);
        return record(
          actor,
          request.tool,
          "owner_explicit",
          null,
          from,
          request.required,
          undefined,
          channel,
        );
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
        return record(
          actor,
          request.tool,
          "profile_risk_level",
          actor.id,
          from,
          request.risk,
          undefined,
          channel,
        );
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
        return record(
          actor,
          request.tool,
          "standing_allowed",
          null,
          from,
          request.allowed,
          undefined,
          channel,
        );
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
        return record(
          actor,
          request.tool,
          "standing_approval",
          profileId,
          from,
          request.granted,
          undefined,
          channel,
        );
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
        return record(
          actor,
          request.tool,
          "standing_unattended",
          actor.id,
          from,
          request.allowed,
          undefined,
          channel,
        );
      }
      case "action_preference": {
        let existingRow: ActionPreferenceRow | undefined;
        let profileId: string;
        let scope: ActionPreferenceScope;
        if (request.preferenceId !== undefined) {
          existingRow = findPreferenceById(request.preferenceId);
          if (existingRow === undefined || existingRow.tool !== request.tool) {
            throw new RuleChangeRefusal("invalid_rule_change");
          }
          profileId = existingRow.profile_id;
          scope = scopeOfRow(existingRow);
        } else {
          if (request.agentId === undefined) throw new RuleChangeRefusal("invalid_rule_change");
          const targetId =
            request.profile === undefined
              ? actor === "alfred"
                ? undefined
                : actor.id
              : profileIdOf(request.profile);
          if (targetId === undefined) throw new RuleChangeRefusal("invalid_rule_change");
          profileId = targetId;
          const normalizedTarget: ActionTarget | null =
            request.target === undefined || request.target === null
              ? null
              : {
                  key: request.target.key,
                  value: canonicalJson(request.target.value),
                };
          const normalizedConditions = canonicalJson(request.conditions ?? {}) as Record<
            string,
            Json
          >;
          scope = buildScope({
            profileId,
            agentId: request.agentId,
            tool: request.tool,
            target: normalizedTarget,
            conditions: normalizedConditions,
          });
        }
        const { recorded } = writeActionPreference({
          actor,
          profileId,
          scope,
          declared: declaredRisk(request.tool),
          choice: request.choice,
          unattended: request.unattended,
          expiresAt: request.expiresAt,
          existingRow,
          channel,
        });
        return recorded.at(-1);
      }
      case "action_preference_unattended": {
        if (actor === "alfred") throw new RuleChangeRefusal("rule_not_allowed");
        const existing = findPreferenceById(request.preferenceId);
        if (
          existing === undefined ||
          existing.tool !== request.tool ||
          existing.profile_id !== actor.id ||
          existing.preference !== "remember"
        ) {
          throw new RuleChangeRefusal("invalid_rule_change");
        }
        const from = existing.unattended === 1;
        if (from === request.allowed) return undefined;
        if (request.allowed) {
          validatePreferenceRemember(
            actor.id,
            request.tool,
            declaredRisk(request.tool),
            existing.expires_at,
          );
        }
        db.prepare("UPDATE action_preferences SET unattended = ?, updated_at = ? WHERE id = ?").run(
          request.allowed ? 1 : 0,
          new Date(now()).toISOString(),
          existing.id,
        );
        return record(
          actor,
          request.tool,
          "action_preference_unattended",
          actor.id,
          from,
          request.allowed,
          scopeOfRow(existing),
          channel,
        );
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
  function applyChange(
    actor: RuleActor,
    request: RuleChangeRequest,
    channel?: RuleChangeChannel,
  ): number | undefined {
    if (!known(request.tool)) throw new RuleChangeRefusal("rule_unknown_tool");
    if (catalog.get(request.tool) !== undefined && !catalog.isGoverned(request.tool)) {
      throw new RuleChangeRefusal("rule_not_governed");
    }
    return apply(actor, request, channel);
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
  function change(
    actor: RuleActor,
    request: RuleChangeRequest,
    options?: { channel?: RuleChangeChannel },
  ): StoredToolRules {
    const beforeId = (
      db.prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM rule_changes").get() as {
        maxId: number;
      }
    ).maxId;
    db.exec("BEGIN IMMEDIATE");
    let recorded: number | undefined;
    try {
      recorded = applyChange(actor, request, options?.channel);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (recorded !== undefined) {
      const rows = db
        .prepare(`${historySelect} WHERE c.id > ? ORDER BY c.id`)
        .all(beforeId) as unknown as HistoryRow[];
      for (const row of rows) announce(toChange(row), row.target_id);
    }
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
    grantStandingWithin: (
      profileId: string,
      tool: string,
      channel?: RuleChangeChannel,
    ): number | undefined => {
      if (ownerExplicit(tool)) throw new RuleChangeRefusal("rule_not_allowed");
      return applyChange(
        { id: profileId, owner: profileId === OWNER_ID },
        { kind: "standing_approval", tool, granted: true },
        channel,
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
     * Applies an individual action preference inside the caller's transaction (`claim`).
     * Returns the recorded `rule_changes` ids to announce once the transaction commits.
     */
    applyActionPreferenceWithin: (input: ActionPreferenceDecisionInput): number[] => {
      if (!known(input.tool)) throw new RuleChangeRefusal("rule_unknown_tool");
      if (catalog.get(input.tool) !== undefined && !catalog.isGoverned(input.tool)) {
        throw new RuleChangeRefusal("rule_not_governed");
      }
      const { target, conditions } = extractTargetAndConditions(input.arguments);
      const scope = buildScope({
        profileId: input.profileId,
        agentId: input.agentId,
        agentName: input.agentName,
        tool: input.tool,
        toolLabel: input.toolLabel,
        target,
        conditions,
      });
      return writeActionPreference({
        actor: { id: input.profileId, owner: input.profileId === OWNER_ID },
        profileId: input.profileId,
        scope,
        declared: input.declared,
        choice: input.choice,
        unattended: input.unattended,
        expiresAt: input.expiresAt,
        channel: input.channel,
      }).recorded;
    },

    /**
     * Computes the live policy, scope, and permitted preference choices for an Approval card.
     */
    policyForApproval(params: {
      profileId: string;
      deciderId: string;
      agentId: string;
      agentName: string;
      tool: string;
      toolLabel: string;
      declared: RiskLevel;
      arguments: Record<string, unknown>;
    }): ApprovalPolicy {
      const { target, conditions } = extractTargetAndConditions(params.arguments);
      const scope = buildScope({
        profileId: params.profileId,
        agentId: params.agentId,
        agentName: params.agentName,
        tool: params.tool,
        toolLabel: params.toolLabel,
        target,
        conditions,
      });
      const exactKey = scopeKeyOf({
        agentId: params.agentId,
        tool: params.tool,
        target,
        conditions,
      });
      const exactPref = findExactPreference(params.profileId, exactKey);
      const activeExact =
        exactPref !== undefined && !isPreferenceExpired(exactPref) ? exactPref : undefined;
      const alwaysAskMatch = findMatchingAlwaysAsk(
        params.profileId,
        params.tool,
        params.agentId,
        params.arguments,
      );
      const scopedStandingMatch = findMatchingScopedStanding(
        params.profileId,
        params.tool,
        params.agentId,
        params.arguments,
        false,
      );
      const defaultRule = computeDefaultRule(params.profileId, params.tool, params.declared, false);
      const effectiveRule = computeEffectiveRuleFromMatches(
        params.profileId,
        params.tool,
        params.declared,
        false,
        alwaysAskMatch,
        scopedStandingMatch,
      );
      const entry = catalog.get(params.tool);
      const governed = entry === undefined || catalog.isGoverned(params.tool);
      const routed = params.profileId !== params.deciderId;
      const risk = effectiveRisk(params.profileId, params.tool, params.declared);

      let canRemember = true;
      let rememberUnavailableReason: string | undefined;
      let canAlwaysAsk = true;
      let alwaysAskUnavailableReason: string | undefined;

      if (routed) {
        canRemember = false;
        rememberUnavailableReason = "Approvals routed from another Profile cannot be remembered.";
        canAlwaysAsk = false;
        alwaysAskUnavailableReason =
          "Approvals routed from another Profile keep that Profile's own preferences.";
      } else if (!governed) {
        canRemember = false;
        rememberUnavailableReason = "The Approval rules never route this Tool's calls.";
        canAlwaysAsk = false;
        alwaysAskUnavailableReason = "The Approval rules never route this Tool's calls.";
      } else if (risk === "read") {
        canRemember = false;
        rememberUnavailableReason = "Read Tools never ask.";
        canAlwaysAsk = false;
        alwaysAskUnavailableReason = "Read Tools never ask.";
      } else {
        if (risk === "destructive") {
          canRemember = false;
          rememberUnavailableReason = "Destructive calls always ask and cannot be remembered.";
        } else if (ownerExplicit(params.tool)) {
          canRemember = false;
          rememberUnavailableReason = "Every call to this Tool asks the Owner.";
        } else if (!standingAllowed(params.tool)) {
          canRemember = false;
          rememberUnavailableReason = "The Owner hasn't allowed Standing Approval for this Tool.";
        }
      }

      return {
        effectiveRule,
        defaultRule,
        preference: activeExact?.preference ?? null,
        ...(activeExact === undefined ? {} : { preferenceId: activeExact.id }),
        scope,
        canRemember,
        ...(rememberUnavailableReason === undefined ? {} : { rememberUnavailableReason }),
        canAlwaysAsk,
        ...(alwaysAskUnavailableReason === undefined ? {} : { alwaysAskUnavailableReason }),
      };
    },

    /** Saved individual action preferences visible to `viewer`. */
    actionPreferences(viewer: { id: string; owner: boolean }): ActionPreference[] {
      const rows = (viewer.owner
        ? db
            .prepare(
              `SELECT * FROM action_preferences
               WHERE profile_id = ? OR preference = 'remember'
               ORDER BY updated_at DESC, id DESC`,
            )
            .all(viewer.id)
        : db
            .prepare(
              `SELECT * FROM action_preferences
               WHERE profile_id = ?
               ORDER BY updated_at DESC, id DESC`,
            )
            .all(viewer.id)) as unknown as ActionPreferenceRow[];
      return rows.map((row) => toActionPreference(row, viewer.id));
    },

    /**
     * Decides, when the call runs, whether `profileId`'s call to `tool` needs an Approval and from
     * whom. The Owner's explicit rule always asks the Owner. `Always ask` preferences override
     * broader Standing Approvals. A scoped or broader Standing Approval covers a `write` call only
     * while the Owner allows Standing Approval for the Tool, and in unattended runs (Triggers and
     * Follow-ups) only when explicitly enabled. A `destructive` call always asks, and no Standing
     * Approval covers it.
     */
    route(
      profileId: string,
      tool: string,
      declared: RiskLevel,
      unattended = false,
      context?: ApprovalRouteContext,
    ): ApprovalRoute {
      const risk = effectiveRisk(profileId, tool, declared);
      if (risk === "read") return { ask: false };
      if (ownerExplicit(tool)) return { ask: true, risk, deciderId: OWNER_ID };
      if (risk === "write" && context?.agentId !== undefined && context.arguments !== undefined) {
        if (
          findMatchingAlwaysAsk(profileId, tool, context.agentId, context.arguments) !== undefined
        ) {
          return { ask: true, risk, deciderId: profileId };
        }
        if (standingAllowed(tool)) {
          const scoped = findMatchingScopedStanding(
            profileId,
            tool,
            context.agentId,
            context.arguments,
            unattended,
          );
          if (scoped !== undefined) {
            return scoped.grant_change_id === null
              ? { ask: false }
              : { ask: false, standing: scoped.grant_change_id };
          }
        }
      }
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
