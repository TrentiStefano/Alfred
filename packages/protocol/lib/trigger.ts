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
  /**
   * Every N hours (1 to 12), on the hour in the host's zone: the hours of the day that N divides,
   * counted from midnight (for 4: 00:00, 04:00, 08:00 ...).
   */
  z.strictObject({ kind: z.literal("hourly"), every: z.number().int().min(1).max(12) }),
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
  /** The name an event that takes one asks for, such as the tag of "Document tagged X". */
  parameter: z.string().trim().min(1).max(80).exactOptional(),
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

/** The most Triggers a Profile can have. */
export const TRIGGER_LIMIT_PER_PROFILE = 50;

/** A Trigger that would run more often than this in one hour pauses itself. */
export const TRIGGER_MAX_RUNS_PER_HOUR = 12;

/** Which new Attachments fire a "New Attachment" Trigger: any, only photos, or only PDFs. */
export const TriggerAttachmentFilterSchema = z.enum(["any", "photos", "pdfs"]);
export type TriggerAttachmentFilter = z.infer<typeof TriggerAttachmentFilterSchema>;

/**
 * One of Alfred's own events, which needs no Connector. "New Attachment" fires when the Profile
 * adds an Attachment (one made inside a Trigger run never counts), optionally only photos or only
 * PDFs.
 */
export const TriggerAlfredEventSchema = z.strictObject({
  key: z.literal("new_attachment"),
  filter: TriggerAttachmentFilterSchema,
});
export type TriggerAlfredEvent = z.infer<typeof TriggerAlfredEventSchema>;

/** An Alfred event source as a Profile sees it, with the words to show for it. */
export const TriggerAlfredEventViewSchema = TriggerAlfredEventSchema.extend({
  /** Such as "New Attachment (photos)". */
  label: z.string().min(1),
});
export type TriggerAlfredEventView = z.infer<typeof TriggerAlfredEventViewSchema>;

/**
 * What a webhook Trigger waits for: a call to its own URL with its token. It has no settings; the
 * URL and token are the daemon's to make.
 */
export const TriggerWebhookSourceSchema = z.strictObject({});
export type TriggerWebhookSource = z.infer<typeof TriggerWebhookSourceSchema>;

/** A webhook source as a Profile sees it: where to call, relative to the daemon's address. */
export const TriggerWebhookViewSchema = z.strictObject({
  path: z.string().startsWith("/"),
});
export type TriggerWebhookView = z.infer<typeof TriggerWebhookViewSchema>;

/** A Profile adds a Trigger for one of its own Agents, on a schedule, a Connector event, an Alfred event or a webhook. */
export const TriggerCreateRequestSchema = z
  .strictObject({
    name: TriggerNameSchema,
    agentId: AgentIdSchema,
    instructions: TriggerInstructionsSchema,
    schedule: TriggerScheduleSchema.exactOptional(),
    event: TriggerEventSourceSchema.exactOptional(),
    /** One of Alfred's own events, such as "New Attachment". */
    alfredEvent: TriggerAlfredEventSchema.exactOptional(),
    webhook: TriggerWebhookSourceSchema.exactOptional(),
    /** Default `always`. */
    notify: TriggerNotifySchema.exactOptional(),
    /** Whether a notification carries the reply or the `notify` text; default `false`. */
    showContent: z.boolean().exactOptional(),
    /** Default `false`. */
    postInMainChat: z.boolean().exactOptional(),
  })
  .refine(
    (request) =>
      [request.schedule, request.event, request.alfredEvent, request.webhook].filter(
        (source) => source !== undefined,
      ).length === 1,
    {
      error:
        "A Trigger has exactly one source: a schedule, a Connector event, an Alfred event or a webhook.",
    },
  );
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
    postInMainChat: z.boolean(),
  })
  .partial()
  .refine((update) => Object.keys(update).length > 0);
export type TriggerUpdateRequest = z.infer<typeof TriggerUpdateRequestSchema>;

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
          /** Present when the event asks for a name, such as a tag; `label` words the field. */
          parameter: z.strictObject({ label: z.string().min(1) }).exactOptional(),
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

/**
 * `missed`: its due time passed while Alfred was off and it waits for "Run now" or "Skip".
 * `skipped`: it never ran: skipped by the Profile, unanswered until the next due time, or due while
 * the previous run was still going.
 */
export const TriggerRunStatusSchema = z.enum([
  "running",
  "waiting_approval",
  "done",
  "failed",
  "missed",
  "skipped",
]);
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
  /** Set for an Alfred event Trigger, such as "New Attachment". */
  alfredEvent: TriggerAlfredEventViewSchema.exactOptional(),
  /** Set for a webhook Trigger; its token is never part of a Trigger. */
  webhook: TriggerWebhookViewSchema.exactOptional(),
  notify: TriggerNotifySchema,
  showContent: z.boolean(),
  /** Whether each finished run also posts a Trigger card in the Profile's Main Agent Thread. */
  postInMainChat: z.boolean(),
  /** The Trigger's own Thread, where its runs go. */
  threadId: z.string().min(1),
  /** A paused Trigger never runs until it is resumed. */
  paused: z.boolean(),
  /** Why a Trigger paused itself, in plain words; absent when the Profile paused it. */
  pausedReason: z.string().min(1).exactOptional(),
  /** A "once" Trigger that has run (or whose time has passed) has nothing left to do. */
  finished: z.boolean(),
  /** When it runs next, or `null` when nothing is due. */
  nextRunAt: z.iso.datetime().nullable(),
  lastRun: TriggerRunSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Trigger = z.infer<typeof TriggerSchema>;

/**
 * A webhook Trigger as created or regenerated: the one time its token is shown. Later reads are a
 * plain Trigger.
 */
export const TriggerWithTokenSchema = TriggerSchema.extend({
  webhookToken: z.string().min(1).exactOptional(),
});
export type TriggerWithToken = z.infer<typeof TriggerWithTokenSchema>;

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

/**
 * A card in a Trigger's Thread for a due time that did not run: `missed` (Alfred was off; the
 * Profile may run it now or skip it) or `skipped` (the previous run was still going). Whether a
 * missed card is still open is the run's status, as the Trigger's runs list shows it.
 */
export const TriggerNoteCardSchema = z.strictObject({
  kind: z.enum(["missed", "skipped"]),
  triggerId: z.string().min(1),
  runId: z.string().min(1),
  triggerName: TriggerNameSchema,
  /** The due time that did not run. */
  scheduledFor: z.iso.datetime(),
  /** What the card says, such as "Morning Briefing didn't run at 07:30 (Alfred was off)." */
  text: z.string().min(1),
});
export type TriggerNoteCard = z.infer<typeof TriggerNoteCardSchema>;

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
/** A one-time Follow-up scheduled by an Agent in a Thread. */
export const FollowUpSchema = z.strictObject({
  id: z.string().min(1),
  threadId: z.string().min(1),
  agentId: AgentIdSchema,
  dueAt: z.iso.datetime(),
  note: z.string().trim().min(1).max(4000),
  createdAt: z.iso.datetime(),
});
export type FollowUp = z.infer<typeof FollowUpSchema>;

export const FollowUpsListSchema = z.strictObject({ followUps: z.array(FollowUpSchema) });
export type FollowUpsList = z.infer<typeof FollowUpsListSchema>;
