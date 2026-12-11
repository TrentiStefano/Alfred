import { z } from "zod";
import { AgentIdSchema } from "./profile.ts";

/** A time of day, `HH:MM` on a 24-hour clock, in the host's time zone. */
export const TriggerTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

function uniqueNumbers(min: number, max: number) {
  return z
    .array(z.number().int().min(min).max(max))
    .min(1)
    .max(max)
    .refine((values) => new Set(values).size === values.length);
}

/** When a scheduled Trigger runs: a structured value, never a cron expression. */
export const TriggerScheduleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), time: TriggerTimeSchema }),
  /** On chosen weekdays, 1 (Monday) to 7 (Sunday). */
  z.strictObject({
    kind: z.literal("weekdays"),
    days: uniqueNumbers(1, 7),
    time: TriggerTimeSchema,
  }),
  /** In chosen months (1 to 12), on a day 1 to 31 or the last day; a day the month lacks runs on its last day. */
  z.strictObject({
    kind: z.literal("monthly"),
    months: uniqueNumbers(1, 12),
    day: z.union([z.number().int().min(1).max(31), z.literal("last")]),
    time: TriggerTimeSchema,
  }),
  /** Every year on a date; a day the month lacks (29 February) runs on its last day. */
  z.strictObject({
    kind: z.literal("yearly"),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31),
    time: TriggerTimeSchema,
  }),
  /** Once, on a calendar date `YYYY-MM-DD`. */
  z.strictObject({
    kind: z.literal("once"),
    date: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/),
    time: TriggerTimeSchema,
  }),
]);
export type TriggerSchedule = z.infer<typeof TriggerScheduleSchema>;

export const TriggerNameSchema = z.string().trim().min(1).max(80);
export const TriggerInstructionsSchema = z.string().trim().min(1).max(4000);

/** When a finished run notifies the Profile: every time, only when the Agent calls `notify`, or never. */
export const TriggerNotifySchema = z.enum(["always", "agent", "never"]);
export type TriggerNotify = z.infer<typeof TriggerNotifySchema>;

/** A Profile adds a Trigger for one of its own Agents. */
export const TriggerCreateRequestSchema = z.strictObject({
  name: TriggerNameSchema,
  agentId: AgentIdSchema,
  instructions: TriggerInstructionsSchema,
  schedule: TriggerScheduleSchema,
  /** Default `always`. */
  notify: TriggerNotifySchema.exactOptional(),
  /** Whether a notification carries the reply or the `notify` text; default `false`. */
  showContent: z.boolean().exactOptional(),
});
export type TriggerCreateRequest = z.infer<typeof TriggerCreateRequestSchema>;

/** Changes to a Trigger: any of its fields, and `paused` to pause or resume it. */
export const TriggerUpdateRequestSchema = z
  .strictObject({
    name: TriggerNameSchema,
    agentId: AgentIdSchema,
    instructions: TriggerInstructionsSchema,
    schedule: TriggerScheduleSchema,
    paused: z.boolean(),
    notify: TriggerNotifySchema,
    showContent: z.boolean(),
  })
  .partial()
  .refine((update) => Object.keys(update).length > 0);
export type TriggerUpdateRequest = z.infer<typeof TriggerUpdateRequestSchema>;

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
  notify: TriggerNotifySchema,
  showContent: z.boolean(),
  /** The Trigger's own Thread, where its runs go. */
  threadId: z.string().min(1),
  /** A paused Trigger never runs until it is resumed. */
  paused: z.boolean(),
  /** A "once" Trigger that has run (or whose time has passed) has nothing left to do. */
  finished: z.boolean(),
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
