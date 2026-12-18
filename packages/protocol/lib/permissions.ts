import { z } from "zod";
import { AgentIdSchema } from "./profile.ts";

/** A Tool call's consequence: `read`, `write` or `destructive`. */
export const RiskLevelSchema = z.enum(["read", "write", "destructive"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const ToolNameSchema = z.string().min(1).max(128);

/** The Module or Connector a Tool belongs to, by the name people see. */
export const ToolSourceSchema = z.strictObject({
  kind: z.enum(["module", "connector"]),
  name: z.string().min(1),
});
export type ToolSource = z.infer<typeof ToolSourceSchema>;

/** A stable target identifier extracted from a Tool call's arguments. */
export const ActionTargetSchema = z.strictObject({
  key: z.string().min(1),
  value: z.json(),
});
export type ActionTarget = z.infer<typeof ActionTargetSchema>;

/**
 * Tight scope of an individual action preference:
 * [Agent, Connector or Module, Tool, stable target identifier, material argument conditions].
 */
export const ActionPreferenceScopeSchema = z.strictObject({
  agentId: AgentIdSchema,
  agentName: z.string().min(1),
  source: ToolSourceSchema.exactOptional(),
  tool: ToolNameSchema,
  toolLabel: z.string().min(1),
  target: ActionTargetSchema.nullable(),
  conditions: z.record(z.string(), z.json()),
});
export type ActionPreferenceScope = z.infer<typeof ActionPreferenceScopeSchema>;

/** Stored individual action preference mode: scoped Standing Approval or Always ask. */
export const ActionPreferenceModeSchema = z.enum(["remember", "always_ask"]);
export type ActionPreferenceMode = z.infer<typeof ActionPreferenceModeSchema>;

/** Preference choice when deciding or managing an individual action. */
export const ActionPreferenceChoiceSchema = z.enum(["remember", "always_ask", "use_default"]);
export type ActionPreferenceChoice = z.infer<typeof ActionPreferenceChoiceSchema>;

/** Why the effective rule for a Tool or scoped action applies. */
export const EffectiveRuleSourceSchema = z.enum([
  "owner_baseline",
  "profile_risk",
  "owner_explicit",
  "always_ask",
  "scoped_standing",
  "broader_standing",
]);
export type EffectiveRuleSource = z.infer<typeof EffectiveRuleSourceSchema>;

/** What the effective rule does for matching calls. */
export const EffectiveRuleEffectSchema = z.enum(["allow", "ask", "ask_owner"]);
export type EffectiveRuleEffect = z.infer<typeof EffectiveRuleEffectSchema>;

/** Effective rule summary and whether a password is required. */
export const EffectiveRuleSummarySchema = z.strictObject({
  effect: EffectiveRuleEffectSchema,
  risk: RiskLevelSchema,
  source: EffectiveRuleSourceSchema,
  passwordRequired: z.boolean(),
});
export type EffectiveRuleSummary = z.infer<typeof EffectiveRuleSummarySchema>;

/** One saved individual action preference for a Profile. */
export const ActionPreferenceSchema = z.strictObject({
  id: z.string().min(1),
  profile: z.string().min(1),
  /** Whether this preference belongs to the signed-in Profile viewing it. */
  own: z.boolean().exactOptional(),
  scopeKey: z.string().regex(/^[0-9a-f]{64}$/),
  scope: ActionPreferenceScopeSchema,
  mode: ActionPreferenceModeSchema,
  unattended: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  expired: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  effectiveRule: EffectiveRuleSummarySchema,
  defaultRule: EffectiveRuleSummarySchema,
});
export type ActionPreference = z.infer<typeof ActionPreferenceSchema>;

/**
 * One Tool on the Permissions page, with the rules in force for the Profile viewing it. A Tool the
 * daemon doesn't install now, such as one of a disabled Connector, shows as not `available`; one
 * Alfred no longer knows at all keeps its rules and also has no built-in Risk level or source.
 */
export const ToolRulesSchema = z.strictObject({
  tool: ToolNameSchema,
  label: z.string().min(1),
  available: z.boolean(),
  /**
   * For a remote Connector's Tool that can't be used now: why, in plain words (its server can't be
   * reached, or it refuses the token). The Tool and its rules stay listed.
   */
  unavailableReason: z.string().exactOptional(),
  /**
   * Whether these rules decide the Tool's calls. A Tool they never route (such as a Shopping List
   * Tool whose batch asks when it is added) is listed, but its rules can't be changed.
   */
  governed: z.boolean(),
  builtInRisk: RiskLevelSchema.exactOptional(),
  source: ToolSourceSchema.exactOptional(),
  /**
   * Whether a remote Connector's Tool still has no Owner baseline, so it stays `destructive` until
   * the Owner classifies it or accepts its suggested level.
   */
  unclassified: z.boolean(),
  /**
   * The Risk level Alfred suggests for an unclassified Tool, from its known server's table or the
   * server's hints. Only a suggestion: it applies when the Owner accepts it.
   */
  suggestedRisk: RiskLevelSchema.exactOptional(),
  /** The Owner's baseline for every Profile, or `null` when the built-in Risk level applies. */
  baseline: RiskLevelSchema.nullable(),
  /** Whether every call to the Tool needs the Owner's own Approval. */
  ownerExplicit: z.boolean(),
  /** The Risk level that applies to the viewer's calls. */
  effectiveRisk: RiskLevelSchema,
  /** The stricter Risk level the viewer set for its own calls, or `null` when it set none. */
  ownRisk: RiskLevelSchema.nullable(),
  /** Each other Profile's stricter Risk level for the Tool. Only the Owner sees these. */
  profileRisks: z.array(z.strictObject({ profile: z.string().min(1), risk: RiskLevelSchema })),
  /** Whether the Owner allows Profiles to grant Standing Approval for the Tool. Off by default. */
  standingAllowed: z.boolean(),
  /** Whether the viewer has granted its own Standing Approval for the Tool. */
  standingApproval: z.boolean(),
  /** Whether the viewer's Standing Approval also covers unattended runs (Triggers and Follow-ups). */
  standingUnattended: z.boolean(),
  /**
   * For the Owner only: the usernames of every other Profile with a Standing Approval for the Tool,
   * which the Owner may revoke.
   */
  standingApprovals: z.array(z.string().min(1)).exactOptional(),
  /**
   * The viewer's Agents that have the Tool, by their Modules and Connectors, with the names the
   * viewer gave them. A Connector's Tools run in each such Agent's own Environment.
   */
  agents: z.array(z.strictObject({ id: AgentIdSchema, name: z.string().min(1) })),
});
export type ToolRules = z.infer<typeof ToolRulesSchema>;

/** `GET /auth/permissions`: every Tool Alfred knows, by source then label. */
export const PermissionsSchema = z.strictObject({
  tools: z.array(ToolRulesSchema),
  /**
   * Whether to show the viewer the one-time notice that its per-list Shopping List Standing Approval
   * was removed when the Shopping List moved onto these rules, so it may grant it again. Dismissed
   * with `POST /auth/permissions/regrant-notice`.
   */
  regrantNotice: z.boolean(),
  /** Saved individual action preferences visible to the signed-in Profile. */
  preferences: z.array(ActionPreferenceSchema).exactOptional(),
});
export type Permissions = z.infer<typeof PermissionsSchema>;

/** `GET /auth/permissions/preferences`: saved individual action preferences. */
export const ActionPreferencesSchema = z.strictObject({
  preferences: z.array(ActionPreferenceSchema),
});
export type ActionPreferences = z.infer<typeof ActionPreferencesSchema>;

/** The kinds of rule a change can touch. */
export const RuleKindSchema = z.enum([
  "risk_level",
  "owner_explicit",
  "profile_risk_level",
  "standing_allowed",
  "standing_approval",
  "standing_unattended",
  "action_preference",
  "action_preference_unattended",
  /** The Shopping List's former "automatic" mode, dropped by Alfred when it moved onto these rules. */
  "shopping_list_automatic",
]);
export type RuleKind = z.infer<typeof RuleKindSchema>;

/**
 * `POST /auth/permissions/rules`: one rule change.
 * - `risk_level`: the Owner's baseline for every Profile; `null` resets it to the built-in Risk level.
 * - `owner_explicit`: whether every call needs the Owner's own Approval.
 * - `profile_risk_level`: a stricter Risk level for the signed-in Profile's own calls, never below
 *   the Owner's baseline; `null` removes it.
 * - `standing_allowed`: whether Profiles may grant Standing Approval for the Tool (Owner only).
 * - `standing_approval`: grant or revoke a Profile's Standing Approval. `profile` is a username and
 *   defaults to the signed-in Profile; only the Owner may name another, and only to revoke.
 * - `standing_unattended`: whether the signed-in Profile's Standing Approval also covers unattended
 *   runs (Triggers and Follow-ups).
 */
export const RuleChangeRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("risk_level"),
    tool: ToolNameSchema,
    risk: RiskLevelSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("owner_explicit"),
    tool: ToolNameSchema,
    required: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("profile_risk_level"),
    tool: ToolNameSchema,
    risk: RiskLevelSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal("standing_allowed"),
    tool: ToolNameSchema,
    allowed: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("standing_approval"),
    tool: ToolNameSchema,
    profile: z.string().min(1).exactOptional(),
    granted: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("standing_unattended"),
    tool: ToolNameSchema,
    allowed: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("action_preference"),
    tool: ToolNameSchema,
    preferenceId: z.string().min(1).exactOptional(),
    agentId: AgentIdSchema.exactOptional(),
    target: ActionTargetSchema.nullable().exactOptional(),
    conditions: z.record(z.string(), z.json()).exactOptional(),
    profile: z.string().min(1).exactOptional(),
    choice: ActionPreferenceChoiceSchema,
    unattended: z.boolean().exactOptional(),
    expiresAt: z.iso.datetime().nullable().exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("action_preference_unattended"),
    tool: ToolNameSchema,
    preferenceId: z.string().min(1),
    allowed: z.boolean(),
  }),
]);
export type RuleChangeRequest = z.infer<typeof RuleChangeRequestSchema>;

/**
 * `POST /auth/permissions/accept-suggestions` (Owner only): sets the suggested Risk level as the
 * Owner's baseline for each unclassified Tool of the Connector named `connector` (its display
 * name, as `source.name`). Each change is recorded in the rule history like any `risk_level` change.
 */
export const AcceptSuggestionsRequestSchema = z.strictObject({ connector: z.string().min(1) });
export type AcceptSuggestionsRequest = z.infer<typeof AcceptSuggestionsRequestSchema>;

/** The Tools whose baselines the request set, with their rules as the Owner now sees them. */
export const AcceptedSuggestionsSchema = z.strictObject({ tools: z.array(ToolRulesSchema) });
export type AcceptedSuggestions = z.infer<typeof AcceptedSuggestionsSchema>;

/** Why a rule change was refused, as `{ error: code }`. */
export const RuleChangeRefusalCodeSchema = z.enum([
  "invalid_rule_change",
  "rule_not_allowed",
  "rule_owner_only",
  "rule_below_baseline",
  "rule_destructive_standing",
  "rule_unknown_tool",
  /** Owner explicit Approval and Standing Approval never apply to a `read` Tool, which never asks. */
  "rule_read_tool",
  /** The rules never route this Tool's calls, so they can't be changed for it. */
  "rule_not_governed",
]);
export type RuleChangeRefusalCode = z.infer<typeof RuleChangeRefusalCodeSchema>;

/** A rule's value: a Risk level, an action preference mode, a switch, or `null` for the default. */
export const RuleValueSchema = z.union([
  RiskLevelSchema,
  ActionPreferenceModeSchema,
  z.boolean(),
  z.null(),
]);
export type RuleValue = z.infer<typeof RuleValueSchema>;

/** Where a rule change came from: the UI, a spoken voice decision/command, or Alfred itself. */
export const RuleChangeChannelSchema = z.enum(["ui", "voice", "system"]);
export type RuleChangeChannel = z.infer<typeof RuleChangeChannelSchema>;

/** One entry of the append-only rule-change history. */
export const RuleChangeSchema = z.strictObject({
  id: z.number().int().positive(),
  at: z.iso.datetime(),
  /** The username of the Profile who made the change, or `null` when Alfred made it. */
  actor: z.string().min(1).nullable(),
  tool: ToolNameSchema,
  kind: RuleKindSchema,
  /** The username of the Profile the rule applies to, or `null` for every Profile. */
  profile: z.string().min(1).nullable(),
  from: RuleValueSchema,
  to: RuleValueSchema,
  /** Channel through which the change was applied (`ui`, `voice`, or `system`). */
  channel: RuleChangeChannelSchema.exactOptional(),
  /** Scope of an `action_preference` or `action_preference_unattended` change. */
  scope: ActionPreferenceScopeSchema.exactOptional(),
});
export type RuleChange = z.infer<typeof RuleChangeSchema>;

/**
 * `GET /auth/permissions/history`: rule changes, oldest first. The Owner reads every entry; a
 * Profile reads the changes for every Profile and those made to its own rules.
 */
export const RuleHistorySchema = z.strictObject({
  changes: z.array(RuleChangeSchema),
});
export type RuleHistory = z.infer<typeof RuleHistorySchema>;

/** A Tool call a Standing Approval let run without asking, kept after the Standing Approval ends. */
export const StandingCallSchema = z.strictObject({
  at: z.iso.datetime(),
  tool: ToolNameSchema,
  /** The username of the Profile whose Agent made the call. */
  profile: z.string().min(1),
  agentName: z.string().min(1),
  threadId: z.string().min(1),
  /** The history entry that granted the Standing Approval which let the call through. */
  grantChangeId: z.number().int().positive(),
});
export type StandingCall = z.infer<typeof StandingCallSchema>;

/**
 * `GET /auth/permissions/standing-calls`: calls Standing Approvals let through, oldest first. The
 * Owner reads every Profile's; a Profile reads its own.
 */
export const StandingCallsSchema = z.strictObject({
  calls: z.array(StandingCallSchema),
});
export type StandingCalls = z.infer<typeof StandingCallsSchema>;
