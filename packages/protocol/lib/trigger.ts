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

/** The fewest minutes between two checks of a polled Connector event. */
export const TRIGGER_MIN_POLL_MINUTES = 5;

/**
 * What a Connector event Trigger waits for: one of the Connector's named events, such as "Event
 * starts in N minutes". A polled event is checked every `intervalMinutes`, never more often than
 * every 5 minutes.
 */
export const TriggerEventSourceSchema = z.strictObject({
  connectorId: z.string().min(1),
  /** The named event's key, as the events catalog lists it. */
  key: z.string().min(1).max(80),
  /** The "N minutes" of an event that takes them. */
  minutes: z.number().int().min(1).max(10080).exactOptional(),
  intervalMinutes: z.number().int().min(TRIGGER_MIN_POLL_MINUTES).max(1440),
});
export type TriggerEventSource = z.infer<typeof TriggerEventSourceSchema>;

/** A Connector event source as a Profile sees it, with the words to show for it. */
export const TriggerEventSourceViewSchema = TriggerEventSourceSchema.extend({
  connectorName: z.string().min(1),
  /** The event's name with its minutes, such as "Event starts in 15 minutes". */
  label: z.string().min(1),
});
export type TriggerEventSourceView = z.infer<typeof TriggerEventSourceViewSchema>;

/** A Profile adds a Trigger for one of its own Agents, on a schedule or on a Connector event. */
export const TriggerCreateRequestSchema = z
  .strictObject({
    name: TriggerNameSchema,
    agentId: AgentIdSchema,
    instructions: TriggerInstructionsSchema,
    schedule: TriggerScheduleSchema.exactOptional(),
    event: TriggerEventSourceSchema.exactOptional(),
  })
  .refine((request) => (request.schedule === undefined) !== (request.event === undefined), {
    error: "A Trigger has exactly one source: a schedule or a Connector event.",
  });
export type TriggerCreateRequest = z.infer<typeof TriggerCreateRequestSchema>;

/** One item an event brought, such as a calendar event or a to-do. */
export const TriggerEventItemSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string(),
  /** When the item starts or is due. */
  at: z.iso.datetime().exactOptional(),
  detail: z.string().exactOptional(),
});
export type TriggerEventItem = z.infer<typeof TriggerEventItemSchema>;

/** The event behind a run, with every item it brought. */
export const TriggerRunEventSchema = z.strictObject({
  name: z.string().min(1),
  connectorName: z.string().min(1).exactOptional(),
  items: z.array(TriggerEventItemSchema),
});
export type TriggerRunEvent = z.infer<typeof TriggerRunEventSchema>;

/** The named events of each Connector a Profile may use, for the Add form. */
export const TriggerEventCatalogSchema = z.strictObject({
  connectors: z.array(
    z.strictObject({
      connectorId: z.string().min(1),
      connectorName: z.string().min(1),
      events: z.array(
        z.strictObject({
          key: z.string().min(1),
          /** The event's name, with "N" where it takes minutes. */
          name: z.string().min(1),
          /** Present when the event takes a number of minutes. */
          minutes: z
            .strictObject({
              default: z.number().int(),
              min: z.number().int(),
              max: z.number().int(),
            })
            .exactOptional(),
        }),
      ),
    }),
  ),
});
export type TriggerEventCatalog = z.infer<typeof TriggerEventCatalogSchema>;

/** Why a run started: its schedule came due, a Connector event brought items, or "Run now". */
export const TriggerRunReasonSchema = z.enum(["scheduled", "manual", "event"]);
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
  /** The event and items behind a run an event started. */
  event: TriggerRunEventSchema.exactOptional(),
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
  /** Set for a scheduled Trigger; exactly one of `schedule` and `event` is set. */
  schedule: TriggerScheduleSchema.exactOptional(),
  /** Set for a Connector event Trigger. */
  event: TriggerEventSourceViewSchema.exactOptional(),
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
  /** The event and items an event run is about. */
  event: TriggerRunEventSchema.exactOptional(),
});
export type TriggerRunCard = z.infer<typeof TriggerRunCardSchema>;
