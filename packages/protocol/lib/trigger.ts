import { z } from "zod";
import { AgentIdSchema } from "./profile.ts";

/** A time of day, `HH:MM` on a 24-hour clock, in the host's time zone. */
export const TriggerTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** When a scheduled Trigger runs: a structured value, never a cron expression. */
export const TriggerScheduleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), time: TriggerTimeSchema }),
]);
export type TriggerSchedule = z.infer<typeof TriggerScheduleSchema>;

export const TriggerNameSchema = z.string().trim().min(1).max(80);
export const TriggerInstructionsSchema = z.string().trim().min(1).max(4000);

/** A Profile adds a Trigger for one of its own Agents. */
export const TriggerCreateRequestSchema = z.strictObject({
  name: TriggerNameSchema,
  agentId: AgentIdSchema,
  instructions: TriggerInstructionsSchema,
  schedule: TriggerScheduleSchema,
  postInMainChat: z.boolean().exactOptional(),
});
export type TriggerCreateRequest = z.infer<typeof TriggerCreateRequestSchema>;

/** Why a run started: its schedule came due, or the Profile asked with "Run now". */
export const TriggerRunReasonSchema = z.enum(["scheduled", "manual"]);
export type TriggerRunReason = z.infer<typeof TriggerRunReasonSchema>;

export const TriggerRunStatusSchema = z.enum(["running", "done", "failed"]);
export type TriggerRunStatus = z.infer<typeof TriggerRunStatusSchema>;

/** One run of a Trigger, as its run card and the Triggers list show it. */
export const TriggerRunSchema = z.strictObject({
  id: z.string().min(1),
  triggerId: z.string().min(1),
  reason: TriggerRunReasonSchema,
  /** The due time a scheduled run was for. */
  scheduledFor: z.iso.datetime().exactOptional(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().exactOptional(),
  status: TriggerRunStatusSchema,
  /** Why a failed run failed, in plain words. */
  error: z.string().min(1).exactOptional(),
});
export type TriggerRun = z.infer<typeof TriggerRunSchema>;

/** A Trigger as its Profile sees it. */
export const TriggerSchema = z.strictObject({
  id: z.string().min(1),
  name: TriggerNameSchema,
  agentId: AgentIdSchema,
  /** The Agent's name, as the Profile sees it. */
  agentName: z.string().min(1),
  instructions: TriggerInstructionsSchema,
  schedule: TriggerScheduleSchema,
  /** Whether each finished run also posts a Trigger card in the Profile's Main Agent Thread. */
  postInMainChat: z.boolean(),
  /** The Trigger's own Thread, where its runs go. */
  threadId: z.string().min(1),
  /** When it runs next, or `null` when nothing is due. */
  nextRunAt: z.iso.datetime().nullable(),
  lastRun: TriggerRunSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Trigger = z.infer<typeof TriggerSchema>;

export const TriggersListSchema = z.strictObject({ triggers: z.array(TriggerSchema) });
export type TriggersList = z.infer<typeof TriggersListSchema>;

/** A Trigger's runs, newest first. */
export const TriggerRunsListSchema = z.strictObject({ runs: z.array(TriggerRunSchema) });
export type TriggerRunsList = z.infer<typeof TriggerRunsListSchema>;

/** What a run card at the start of a run in a Trigger's Thread says: which Trigger, when and why. */
export const TriggerRunCardSchema = z.strictObject({
  triggerId: z.string().min(1),
  runId: z.string().min(1),
  triggerName: TriggerNameSchema,
  reason: TriggerRunReasonSchema,
  scheduledFor: z.iso.datetime().exactOptional(),
});
export type TriggerRunCard = z.infer<typeof TriggerRunCardSchema>;

/** A finished Trigger run's card posted in the Profile's Main Agent Thread. */
export const TriggerResultCardSchema = z.strictObject({
  triggerId: z.string().min(1),
  runId: z.string().min(1),
  triggerName: TriggerNameSchema,
  threadId: z.string().min(1),
  finishedAt: z.iso.datetime(),
  status: z.enum(["done", "failed"]),
  /** The Agent's reply (or failure reason), shown on the card and read by the Main Agent. */
  text: z.string(),
});
export type TriggerResultCard = z.infer<typeof TriggerResultCardSchema>;
