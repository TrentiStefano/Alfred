import { z } from "zod";
import { PROTOCOL_VERSION } from "./version.ts";
import { A2uiSurfaceSchema } from "./surface.ts";
import { AgentIdSchema, ProfileSessionTokenSchema } from "./profile.ts";
import {
  FollowUpSchema,
  TriggerNoteCardSchema,
  TriggerResultCardSchema,
  TriggerRunCardSchema,
} from "./trigger.ts";
import {
  ApprovalDecisionMessageSchema,
  ApprovalSchema,
  DeltaApprovalEventSchema,
} from "./approval.ts";
import { RuleChangeSchema, type RuleChange } from "./permissions.ts";
import { InterruptionSchema } from "./voice.ts";
import {
  AttachmentIdSchema,
  AttachmentRefSchema,
  MAX_ATTACHMENTS_PER_MESSAGE,
} from "./attachment.ts";

export const DEFAULT_MAIN_THREAD_ID = "main";
export const DEFAULT_MAIN_AGENT_NAME = "Alfred";

export const ThreadMessageRoleSchema = z.enum(["owner", "agent"]);
export type ThreadMessageRole = z.infer<typeof ThreadMessageRoleSchema>;

export const ThreadMessageStatusSchema = z.enum(["complete", "streaming", "error", "interrupted"]);
export type ThreadMessageStatus = z.infer<typeof ThreadMessageStatusSchema>;

export const ThreadStatusSchema = z.enum(["idle", "streaming", "error"]);
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>;

export const ProtocolErrorCodeSchema = z.enum([
  "handshake_required",
  "unsupported_protocol_version",
  "invalid_message",
  "unknown_thread",
  "invalid_state",
  "runtime_error",
  "approval_unavailable",
  "approval_mismatch",
  "approval_password_required",
  "approval_password_rejected",
  "approval_standing_unavailable",
  "attachment_refused",
]);
export type ProtocolErrorCode = z.infer<typeof ProtocolErrorCodeSchema>;

export const HelloClientInfoSchema = z.strictObject({
  name: z.string().min(1),
  version: z.string().min(1).exactOptional(),
  platform: z.string().min(1).exactOptional(),
});
export type HelloClientInfo = z.infer<typeof HelloClientInfoSchema>;

export const HelloMessageSchema = z.strictObject({
  type: z.literal("hello"),
  protocolVersion: z.number().int().positive(),
  client: HelloClientInfoSchema.exactOptional(),
  sessionToken: ProfileSessionTokenSchema.exactOptional(),
  /** The Thread this connection serves; the Profile's Main Agent Thread when absent. */
  threadId: z.string().min(1).exactOptional(),
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const SubmitMessageSchema = z
  .strictObject({
    type: z.literal("submit"),
    threadId: z.string().min(1),
    requestId: z.string().min(1),
    /** May be empty when the message carries Attachments. */
    text: z.string(),
    /** Attachments already in the Profile's store, sent with this message. */
    attachments: z
      .array(AttachmentIdSchema)
      .min(1)
      .max(MAX_ATTACHMENTS_PER_MESSAGE)
      .exactOptional(),
  })
  .refine((message) => message.text.trim().length > 0 || (message.attachments?.length ?? 0) > 0, {
    error: "text must not be blank without attachments",
    path: ["text"],
  });
export type SubmitMessage = z.infer<typeof SubmitMessageSchema>;

/**
 * Stop the Agent's current turn in a Thread the Profile talks in. Its queued messages are withdrawn,
 * its in-flight Delegations are cancelled, and the Approvals they raised become `cancelled`.
 */
export const StopMessageSchema = z.strictObject({
  type: z.literal("stop"),
  threadId: z.string().min(1),
});
export type StopMessage = z.infer<typeof StopMessageSchema>;

/** Dispatches a Surface Button action and current `dataModel` to the Thread's Agent. */
export const SurfaceActionMessageSchema = z.strictObject({
  type: z.literal("surface_action"),
  threadId: z.string().min(1),
  requestId: z.string().min(1),
  surfaceId: z.string().min(1),
  actionName: z.string().min(1),
  dataModel: z.record(z.string(), z.json()),
});
export type SurfaceActionMessage = z.infer<typeof SurfaceActionMessageSchema>;

export const ClientMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  SubmitMessageSchema,
  StopMessageSchema,
  ApprovalDecisionMessageSchema,
  SurfaceActionMessageSchema,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

/**
 * The Main Agent's suggestion to continue with one of the Profile's Subagents, carrying a brief the
 * Main Agent wrote. Nothing is sent: the Profile may send the brief, edited or not, in that
 * Subagent's direct Thread.
 */
export const HandoffSuggestionSchema = z.strictObject({
  /** The Subagent, as `GET /auth/agents` lists it. */
  agentId: AgentIdSchema,
  brief: z
    .string()
    .min(1)
    .refine((value) => value.trim().length > 0, "brief must not be blank"),
});
export type HandoffSuggestion = z.infer<typeof HandoffSuggestionSchema>;

export const ThreadMessageSchema = z.strictObject({
  id: z.string().min(1),
  role: ThreadMessageRoleSchema,
  text: z.string(),
  status: ThreadMessageStatusSchema,
  requestId: z.string().min(1).exactOptional(),
  /** Set on an Agent item that is a Handoff suggestion rather than a reply. */
  handoff: HandoffSuggestionSchema.exactOptional(),
  /** Set on an Agent item carrying an interactive A2UI Surface. */
  surface: A2uiSurfaceSchema.exactOptional(),
  /** Photos and files sent with the message. */
  attachments: z.array(AttachmentRefSchema).exactOptional(),
  /** Set on the item that starts a Trigger run: the run card in the Trigger's Thread. */
  triggerRun: TriggerRunCardSchema.exactOptional(),
  /** Set on a finished Trigger run's card posted in the Profile's Main Agent Thread. */
  triggerCard: TriggerResultCardSchema.exactOptional(),
  /** Set on a missed or skipped due time's card in a Trigger's Thread. */
  triggerNote: TriggerNoteCardSchema.exactOptional(),
  createdAt: z.iso.datetime(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

/**
 * An Owner message the daemon admitted but the Agent has not picked up yet, for example while its
 * turn waits for an Approval. It becomes a normal Owner message, with the same `requestId`, once the
 * Agent picks it up.
 */
export const QueuedMessageSchema = z.strictObject({
  id: z.string().min(1),
  requestId: z.string().min(1),
  text: z.string(),
  attachments: z.array(AttachmentRefSchema).exactOptional(),
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

/**
 * What a Thread is: the Main Agent Thread, a Subagent's direct Thread with the Profile, or a
 * Subagent's read-only Thread for questions delegated by a Main Agent Thread, or a Trigger's
 * read-only Thread of its runs.
 */
export const ThreadKindSchema = z.enum(["main", "direct", "delegated", "trigger"]);
export type ThreadKind = z.infer<typeof ThreadKindSchema>;

/**
 * What an Agent is doing right now in a Thread, for a live status line: the acting Agent and a short
 * action label such as "Thinking…". During a Delegation it names the Subagent being asked and the
 * delegated Thread where the Subagent works on the question.
 */
export const AgentActivitySchema = z.strictObject({
  /** The acting Agent, as `GET /auth/agents` lists it. */
  agentId: AgentIdSchema,
  label: z.string().min(1),
  delegation: z
    .strictObject({
      /** The Subagent asked, as `GET /auth/agents` lists it. */
      agentId: AgentIdSchema,
      /** The Subagent's delegated Thread answering the question. */
      threadId: z.string().min(1),
    })
    .exactOptional(),
});
export type AgentActivity = z.infer<typeof AgentActivitySchema>;

/**
 * A gated call a restart cut off after it started, so whether its change happened is unknown.
 * Its next identical call asks for a fresh decision; the arguments are never echoed here.
 */
export const UncertainCallSchema = z.strictObject({
  tool: z.string().min(1),
  toolLabel: z.string().min(1),
  /** When the call was cut off, ISO 8601. */
  since: z.string().min(1),
});
export type UncertainCall = z.infer<typeof UncertainCallSchema>;

export const ThreadSnapshotSchema = z.strictObject({
  id: z.string().min(1),
  agentName: z.string().min(1),
  /** The Agent this Thread belongs to, as listed by `GET /auth/agents`. */
  agentId: AgentIdSchema.exactOptional(),
  kind: ThreadKindSchema.exactOptional(),
  /** For a delegated Thread: the Main Agent Thread whose questions it answers. */
  delegatedFrom: z.string().min(1).exactOptional(),
  status: ThreadStatusSchema,
  messages: z.array(ThreadMessageSchema),
  /** Approvals this Thread is waiting for. */
  approvals: z.array(ApprovalSchema).exactOptional(),
  /** Calls in this Thread whose outcome a restart left unknown, oldest first. */
  uncertainCalls: z.array(UncertainCallSchema).exactOptional(),
  /** Owner messages waiting for the Agent, oldest first. */
  queued: z.array(QueuedMessageSchema).exactOptional(),
  /** What the Agent is doing right now; absent while it is not working. */
  activity: AgentActivitySchema.exactOptional(),
  /** Where the Profile stopped listening to spoken replies, oldest first. */
  interruptions: z.array(InterruptionSchema).exactOptional(),
  /** Pending Follow-ups scheduled in this Thread, soonest first. */
  followUps: z.array(FollowUpSchema).exactOptional(),
});
export type ThreadSnapshot = z.infer<typeof ThreadSnapshotSchema>;

export const SnapshotMessageSchema = z.strictObject({
  type: z.literal("snapshot"),
  protocolVersion: z.number().int().positive(),
  seq: z.number().int().nonnegative(),
  thread: ThreadSnapshotSchema,
});
export type SnapshotMessage = z.infer<typeof SnapshotMessageSchema>;

export const AckMessageSchema = z.strictObject({
  type: z.literal("ack"),
  threadId: z.string().min(1),
  requestId: z.string().min(1),
  submissionId: z.string().min(1),
  deduplicated: z.boolean().exactOptional(),
});
export type AckMessage = z.infer<typeof AckMessageSchema>;

export const DeltaTurnStartEventSchema = z.strictObject({
  kind: z.literal("turn_start"),
  messageId: z.string().min(1),
  role: ThreadMessageRoleSchema,
  text: z.string().exactOptional(),
  requestId: z.string().min(1).exactOptional(),
  attachments: z.array(AttachmentRefSchema).exactOptional(),
  triggerRun: TriggerRunCardSchema.exactOptional(),
  createdAt: z.iso.datetime(),
});
export type DeltaTurnStartEvent = z.infer<typeof DeltaTurnStartEventSchema>;

export const DeltaTextDeltaEventSchema = z.strictObject({
  kind: z.literal("text_delta"),
  messageId: z.string().min(1),
  delta: z.string().min(1),
});
export type DeltaTextDeltaEvent = z.infer<typeof DeltaTextDeltaEventSchema>;

export const DeltaTurnFinishEventSchema = z.strictObject({
  kind: z.literal("turn_finish"),
  messageId: z.string().min(1),
  status: z.literal("complete"),
});
export type DeltaTurnFinishEvent = z.infer<typeof DeltaTurnFinishEventSchema>;

export const DeltaTurnErrorEventSchema = z.strictObject({
  kind: z.literal("turn_error"),
  messageId: z.string().min(1),
  status: z.enum(["error", "interrupted"]),
  message: z.string().min(1),
});
export type DeltaTurnErrorEvent = z.infer<typeof DeltaTurnErrorEventSchema>;

/** The Thread's queued Owner messages changed; `messages` replaces the whole list, oldest first. */
export const DeltaQueuedEventSchema = z.strictObject({
  kind: z.literal("queued"),
  messages: z.array(QueuedMessageSchema),
});
export type DeltaQueuedEvent = z.infer<typeof DeltaQueuedEventSchema>;

/** The Agent suggested a Handoff: a complete Agent item carrying it joins the Thread. */
export const DeltaHandoffEventSchema = z.strictObject({
  kind: z.literal("handoff"),
  messageId: z.string().min(1),
  handoff: HandoffSuggestionSchema,
  createdAt: z.iso.datetime(),
});
export type DeltaHandoffEvent = z.infer<typeof DeltaHandoffEventSchema>;

/** The Agent rendered a general A2UI Surface: a complete Agent item carrying it joins the Thread. */
export const DeltaSurfaceEventSchema = z.strictObject({
  kind: z.literal("surface"),
  messageId: z.string().min(1),
  surface: A2uiSurfaceSchema,
  createdAt: z.iso.datetime(),
});
export type DeltaSurfaceEvent = z.infer<typeof DeltaSurfaceEventSchema>;

/** An existing Surface in the Thread updated in-place by `surface.surfaceId`. */
export const DeltaSurfaceUpdateEventSchema = z.strictObject({
  kind: z.literal("surface_update"),
  surface: A2uiSurfaceSchema,
  updatedAt: z.iso.datetime(),
});
export type DeltaSurfaceUpdateEvent = z.infer<typeof DeltaSurfaceUpdateEventSchema>;

/** A finished Trigger run's card posted in the Profile's Main Agent Thread. */
export const DeltaTriggerCardEventSchema = z.strictObject({
  kind: z.literal("trigger_card"),
  messageId: z.string().min(1),
  triggerCard: TriggerResultCardSchema,
  createdAt: z.iso.datetime(),
});
export type DeltaTriggerCardEvent = z.infer<typeof DeltaTriggerCardEventSchema>;

/** A due time that did not run: its card joins the Trigger's Thread. */
export const DeltaTriggerNoteEventSchema = z.strictObject({
  kind: z.literal("trigger_note"),
  messageId: z.string().min(1),
  triggerNote: TriggerNoteCardSchema,
  createdAt: z.iso.datetime(),
});
export type DeltaTriggerNoteEvent = z.infer<typeof DeltaTriggerNoteEventSchema>;

/** The Agent's activity changed; without `activity` the Agent stopped working. */
export const DeltaActivityEventSchema = z.strictObject({
  kind: z.literal("activity"),
  activity: AgentActivitySchema.exactOptional(),
});
export type DeltaActivityEvent = z.infer<typeof DeltaActivityEventSchema>;

/** The Profile interrupted a spoken reply: the Thread shows an Interrupted marker there. */
export const DeltaInterruptedEventSchema = z.strictObject({
  kind: z.literal("interrupted"),
  interruption: InterruptionSchema,
});
export type DeltaInterruptedEvent = z.infer<typeof DeltaInterruptedEventSchema>;

/** Pending Follow-ups in this Thread changed (scheduled, ran, or cancelled). */
export const DeltaFollowUpsEventSchema = z.strictObject({
  kind: z.literal("follow_ups"),
  followUps: z.array(FollowUpSchema),
});
export type DeltaFollowUpsEvent = z.infer<typeof DeltaFollowUpsEventSchema>;

export const DeltaEventSchema = z.discriminatedUnion("kind", [
  DeltaTurnStartEventSchema,
  DeltaTextDeltaEventSchema,
  DeltaTurnFinishEventSchema,
  DeltaTurnErrorEventSchema,
  DeltaApprovalEventSchema,
  DeltaQueuedEventSchema,
  DeltaHandoffEventSchema,
  DeltaSurfaceEventSchema,
  DeltaSurfaceUpdateEventSchema,
  DeltaTriggerCardEventSchema,
  DeltaTriggerNoteEventSchema,
  DeltaActivityEventSchema,
  DeltaInterruptedEventSchema,
  DeltaFollowUpsEventSchema,
]);
export type DeltaEvent = z.infer<typeof DeltaEventSchema>;

export const DeltaMessageSchema = z.strictObject({
  type: z.literal("delta"),
  protocolVersion: z.number().int().positive(),
  threadId: z.string().min(1),
  seq: z.number().int().positive(),
  event: DeltaEventSchema,
});
export type DeltaMessage = z.infer<typeof DeltaMessageSchema>;

export const ErrorMessageSchema = z.strictObject({
  type: z.literal("error"),
  code: ProtocolErrorCodeSchema,
  message: z.string().min(1),
  protocolVersion: z.number().int().positive().exactOptional(),
  expectedProtocolVersion: z.number().int().positive().exactOptional(),
  threadId: z.string().min(1).exactOptional(),
  requestId: z.string().min(1).exactOptional(),
});
export type ErrorMessage = z.infer<typeof ErrorMessageSchema>;

/**
 * An Approval rule changed. Sent to every open client the change affects, outside any Thread; the
 * client reads the rules again.
 */
export const RulesChangedMessageSchema = z.strictObject({
  type: z.literal("rules_changed"),
  protocolVersion: z.number().int().positive(),
  change: RuleChangeSchema,
});
export type RulesChangedMessage = z.infer<typeof RulesChangedMessageSchema>;

/**
 * A Profile's theme settings or custom themes changed on another device. Sent to every open client
 * for that Profile; each client re-fetches `GET /auth/theme`.
 */
export const ThemeChangedMessageSchema = z.strictObject({
  type: z.literal("theme_changed"),
  protocolVersion: z.number().int().positive(),
});
export type ThemeChangedMessage = z.infer<typeof ThemeChangedMessageSchema>;

export const DaemonMessageSchema = z.discriminatedUnion("type", [
  SnapshotMessageSchema,
  DeltaMessageSchema,
  AckMessageSchema,
  ErrorMessageSchema,
  RulesChangedMessageSchema,
  ThemeChangedMessageSchema,
]);
export type DaemonMessage = z.infer<typeof DaemonMessageSchema>;

/** Create and validate a `hello` handshake frame. */
export function createHelloMessage(
  options: { protocolVersion?: number; client?: HelloClientInfo } = {},
): HelloMessage {
  return HelloMessageSchema.parse({
    type: "hello",
    protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
    ...(options.client !== undefined ? { client: options.client } : {}),
  });
}

/** Create and validate a `submit` prompt frame. */
export function createSubmitMessage(input: {
  threadId: string;
  requestId: string;
  text: string;
  attachments?: readonly string[];
}): SubmitMessage {
  return SubmitMessageSchema.parse({
    type: "submit",
    threadId: input.threadId,
    requestId: input.requestId,
    text: input.text,
    ...(input.attachments !== undefined && input.attachments.length > 0
      ? { attachments: [...input.attachments] }
      : {}),
  });
}

/** Create and validate a `stop` frame. */
export function createStopMessage(input: { threadId: string }): StopMessage {
  return StopMessageSchema.parse({ type: "stop", threadId: input.threadId });
}

/** Create and validate a `surface_action` frame. */
export function createSurfaceActionMessage(input: {
  threadId: string;
  requestId: string;
  surfaceId: string;
  actionName: string;
  dataModel: Record<string, z.infer<ReturnType<typeof z.json>>>;
}): SurfaceActionMessage {
  return SurfaceActionMessageSchema.parse({
    type: "surface_action",
    threadId: input.threadId,
    requestId: input.requestId,
    surfaceId: input.surfaceId,
    actionName: input.actionName,
    dataModel: input.dataModel,
  });
}

/** Create and validate a `snapshot` frame. */
export function createSnapshotMessage(input: {
  protocolVersion?: number;
  seq: number;
  thread: ThreadSnapshot;
}): SnapshotMessage {
  return SnapshotMessageSchema.parse({
    type: "snapshot",
    protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
    seq: input.seq,
    thread: input.thread,
  });
}

/** Create and validate an `ack` frame. */
export function createAckMessage(input: {
  threadId: string;
  requestId: string;
  submissionId: string;
  deduplicated?: boolean;
}): AckMessage {
  return AckMessageSchema.parse({
    type: "ack",
    threadId: input.threadId,
    requestId: input.requestId,
    submissionId: input.submissionId,
    ...(input.deduplicated !== undefined ? { deduplicated: input.deduplicated } : {}),
  });
}

/** Create and validate a sequenced `delta` frame. */
export function createDeltaMessage(input: {
  protocolVersion?: number;
  threadId: string;
  seq: number;
  event: DeltaEvent;
}): DeltaMessage {
  return DeltaMessageSchema.parse({
    type: "delta",
    protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
    threadId: input.threadId,
    seq: input.seq,
    event: input.event,
  });
}

/** Create and validate an `error` frame. */
export function createErrorMessage(input: {
  code: ProtocolErrorCode;
  message: string;
  protocolVersion?: number;
  expectedProtocolVersion?: number;
  threadId?: string;
  requestId?: string;
}): ErrorMessage {
  return ErrorMessageSchema.parse({
    type: "error",
    code: input.code,
    message: input.message,
    ...(input.protocolVersion !== undefined ? { protocolVersion: input.protocolVersion } : {}),
    ...(input.expectedProtocolVersion !== undefined
      ? { expectedProtocolVersion: input.expectedProtocolVersion }
      : {}),
    ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
  });
}

/** Create and validate a `rules_changed` frame. */
export function createRulesChangedMessage(input: {
  protocolVersion?: number;
  change: RuleChange;
}): RulesChangedMessage {
  return RulesChangedMessageSchema.parse({
    type: "rules_changed",
    protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
    change: input.change,
  });
}

/** Create and validate a `theme_changed` frame. */
export function createThemeChangedMessage(
  input: { protocolVersion?: number } = {},
): ThemeChangedMessage {
  return ThemeChangedMessageSchema.parse({
    type: "theme_changed",
    protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
  });
}

/** Parse and validate an untrusted Client -> Daemon WebSocket payload. */
export function parseClientMessage(input: unknown): ClientMessage {
  return ClientMessageSchema.parse(input);
}

/** Parse and validate an untrusted Daemon -> Client WebSocket payload. */
export function parseDaemonMessage(input: unknown): DaemonMessage {
  return DaemonMessageSchema.parse(input);
}
