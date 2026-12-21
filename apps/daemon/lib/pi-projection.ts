// Projection of Pi Durable transcript entries and live state into Alfred Thread terms.
// The snapshot builder, the watcher seeding and the live delta state machine all classify
// entries the same way through these helpers, so the three paths cannot drift.
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  ToolResultEntry,
  UserEntry,
  type EntryRecord,
  type InboxState,
  type LiveState,
  type RunFailure,
} from "@earendil-works/pi-durable";
import {
  AttachmentRefSchema,
  InterruptionSchema,
  SurfaceActionMessageSchema,
  SurfaceActionSchema,
  TriggerResultCardSchema,
  TriggerNoteCardSchema,
  TriggerRunCardSchema,
  type TriggerResultCard,
  type TriggerNoteCard,
  type TriggerRunCard,
  type A2uiSurface,
  type AttachmentRef,
  type HandoffSuggestion,
  type Interruption,
  type QueuedMessage,
  type SurfaceActionMessage,
} from "@alfred/protocol";
import { ATTACHMENT_CREATE_TOOL_NAME, createdAttachmentsOf } from "./attachment-tools.ts";
import { isAttachDocumentTool } from "./paperless-tools.ts";
import { HANDOFF_TOOL_NAME, handoffOf } from "./handoff-tool.ts";
import { UI_RENDER_TOOL_NAME, UI_UPDATE_TOOL_NAME, surfaceOf } from "./surface-tool.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";

/** Entry kind Alfred uses when it admits an Owner message into a Pi Durable conversation. */
export const ALFRED_OWNER_ENTRY_KIND = "alfred.owner";

/** Entry kind of a question the Main Agent delegated, in a Subagent's delegated Thread. */
export const ALFRED_DELEGATION_ENTRY_KIND = "alfred.delegation";
/** The input that starts a Trigger run: its data carries the run card and the instructions shown. */
export const ALFRED_TRIGGER_RUN_ENTRY_KIND = "alfred.trigger-run";

/** A finished Trigger run's card posted in the Main Agent's Thread. */
export const ALFRED_TRIGGER_CARD_ENTRY_KIND = "alfred.trigger-card";

/** A missed or skipped due time's card in a Trigger's Thread. */
export const ALFRED_TRIGGER_NOTE_ENTRY_KIND = "alfred.trigger-note";

/**
 * Entry kind of where the Profile stopped listening to a spoken reply. It carries data only, so it
 * is written at once, even mid-run, and never reaches the model: the note the Agent gets with the
 * Profile's next turn is added to that turn's text.
 */
export const ALFRED_INTERRUPTION_ENTRY_KIND = "alfred.interruption";

/** Entry kind Alfred uses when the Owner triggers an interactive action from an A2UI Surface. */
export const ALFRED_SURFACE_ACTION_ENTRY_KIND = "alfred.surface-action";

const SurfaceActionEntrySchema = SurfaceActionMessageSchema.pick({
  surfaceId: true,
  actionName: true,
  dataModel: true,
});

export interface SurfaceActionRecord {
  surfaceId: string;
  actionName: string;
  dataModel: SurfaceActionMessage["dataModel"];
}

export type DeclaredSurfaceWrite = {
  tool: string;
  summary: string;
  target?: string;
};

/** Extracts a Surface action payload stored on an `alfred.surface-action` entry's data. */
export function surfaceActionOf(data: EntryRecord["data"]): SurfaceActionRecord | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = SurfaceActionEntrySchema.safeParse(data.surfaceAction);
  return parsed.success ? parsed.data : undefined;
}

/** Extracts a verified declared `write` consent payload stored on an `alfred.surface-action` entry. */
export function declaredWriteOf(data: EntryRecord["data"]): DeclaredSurfaceWrite | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const raw = data.declaredWrite;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const candidate = SurfaceActionSchema.safeParse({
    ...raw,
    name: "declared_write",
    kind: "write",
  });
  if (
    !candidate.success ||
    candidate.data.tool === undefined ||
    candidate.data.summary === undefined
  ) {
    return undefined;
  }
  return {
    tool: candidate.data.tool,
    summary: candidate.data.summary,
    ...(candidate.data.target !== undefined ? { target: candidate.data.target } : {}),
  };
}

/** The data of an interruption entry: the marker's position and the sentence it follows. */
export interface InterruptionRecord extends Interruption {
  /** The caption of the last sentence that finished playing; absent when none did. */
  sentence?: string;
}

/** The interruption an `alfred.interruption` entry's data holds, or `undefined` when it is none. */
export function interruptionOf(data: EntryRecord["data"]): InterruptionRecord | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = InterruptionSchema.safeParse({
    requestId: data.requestId,
    afterSentence: data.afterSentence,
    offset: data.offset,
    ...(typeof data.partial === "boolean" ? { partial: data.partial } : {}),
    ...(typeof data.uncertain === "boolean" ? { uncertain: data.uncertain } : {}),
  });
  if (!parsed.success) return undefined;
  const sentence = data.sentence;
  return { ...parsed.data, ...(typeof sentence === "string" ? { sentence } : {}) };
}

/** What the Agent is told with the Profile's next turn after an interruption. */
export function interruptionNote(interruption: InterruptionRecord): string {
  const where =
    interruption.sentence === undefined
      ? "before the first sentence finished"
      : `after the sentence "${interruption.sentence}"`;
  const uncertainNote = interruption.uncertain
    ? " Because playback confirmation was late or missing, the exact portion heard is uncertain."
    : "";
  return `[Note: the Profile interrupted your last spoken reply and stopped listening ${where}. They did not hear the rest of it.${uncertainNote}]`;
}

export type TerminalStatus = "complete" | "error" | "interrupted";

export type ProjectedEntry =
  | {
      kind: "owner";
      entryId: number;
      messageId: string;
      text: string;
      requestId?: string;
      attachments?: AttachmentRef[];
      /** Set when the entry starts a Trigger run. */
      triggerRun?: TriggerRunCard;
      createdAt: string;
    }
  | {
      /** A finished assistant turn: complete text, or a sanitized error/interruption message. */
      kind: "agent";
      entryId: number;
      messageId: string;
      status: TerminalStatus;
      text: string;
      createdAt: string;
    }
  | {
      /** A Handoff the Main Agent suggested: a card in the Thread, not a turn. */
      kind: "handoff";
      entryId: number;
      messageId: string;
      handoff: HandoffSuggestion;
      createdAt: string;
    }
  | {
      /** A general A2UI Surface rendered by an Agent: a card in the Thread. */
      kind: "surface";
      entryId: number;
      messageId: string;
      surface: A2uiSurface;
      createdAt: string;
    }
  | {
      /** An in-place A2UI Surface update produced by `ui_update`. */
      kind: "surface_update";
      entryId: number;
      messageId: string;
      surface: A2uiSurface;
      createdAt: string;
    }
  | {
      /** An Owner-triggered Surface action carrying updated local `dataModel` values. */
      kind: "surface_action";
      entryId: number;
      messageId: string;
      surfaceAction: SurfaceActionRecord;
      createdAt: string;
    }
  | {
      /** A finished Trigger run's card posted in the Main Agent's Thread. */
      kind: "trigger_card";
      entryId: number;
      messageId: string;
      triggerCard: TriggerResultCard;
      createdAt: string;
    }
  | {
      /** A missed or skipped due time's card in a Trigger's Thread. */
      kind: "trigger_note";
      entryId: number;
      messageId: string;
      triggerNote: TriggerNoteCard;
      createdAt: string;
    }
  | {
      /** The Profile interrupted a spoken reply: a marker in the Thread, not a turn. */
      kind: "interruption";
      entryId: number;
      interruption: InterruptionRecord;
    }
  | {
      /** An intermediate tool-use step with no visible text: not a terminal turn. */
      kind: "agent_tool_use";
      entryId: number;
      createdAt: string;
    };

export interface LiveGeneration {
  taskId: string;
  attempt: number;
  messageId: string;
  text: string;
  createdAt: string;
}

export interface PendingRunFailure {
  taskId: string;
  messageId: string;
  status: Exclude<TerminalStatus, "complete">;
  message: string;
}

function extractOwnerText(content: UserMessage["content"]): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter(
      (block): block is Extract<(typeof content)[number], { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

function extractAssistantText(content: AssistantMessage["content"]): string {
  return content
    .filter(
      (block): block is Extract<AssistantMessage["content"][number], { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

/** The `requestId` an entry carries in its data, when it has one. */
export function extractRequestId(data: EntryRecord["data"]): string | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return undefined;
  }
  const value = data.requestId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function entryMessageId(entry: EntryRecord): string {
  return `entry-${String(entry.id)}`;
}

/** The text the Owner wrote, when the Agent was sent more than that with it. */
function shownOwnerText(data: EntryRecord["data"]): string | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  return typeof data.text === "string" ? data.text : undefined;
}

/** The run card a Trigger run's first entry carries. */
function triggerRunOf(data: EntryRecord["data"]): TriggerRunCard | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = TriggerRunCardSchema.safeParse(data.triggerRun);
  return parsed.success ? parsed.data : undefined;
}

/** The Trigger result card an `alfred.trigger-card` entry carries. */
export function triggerCardOf(data: EntryRecord["data"]): TriggerResultCard | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = TriggerResultCardSchema.safeParse(data.triggerCard);
  return parsed.success ? parsed.data : undefined;
}

/** The missed or skipped card an `alfred.trigger-note` entry carries. */
export function triggerNoteOf(data: EntryRecord["data"]): TriggerNoteCard | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = TriggerNoteCardSchema.safeParse(data.triggerNote);
  return parsed.success ? parsed.data : undefined;
}

/** What the Main Agent is told with the Profile's next turn for new Trigger cards. */
export function triggerCardsNote(cards: readonly TriggerResultCard[]): string {
  return cards
    .map((card) => {
      const time = new Date(card.finishedAt).toISOString().slice(11, 16);
      const status = card.status === "failed" ? "failed" : "finished";
      return `[Trigger "${card.triggerName}" (${time} UTC) ${status}:\n${card.text}]`;
    })
    .join("\n\n");
}

/** The Attachments an Owner entry's data says were sent with it. */
export function attachmentsOf(data: EntryRecord["data"]): AttachmentRef[] | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const parsed = AttachmentRefSchema.array().min(1).safeParse(data.attachments);
  return parsed.success ? parsed.data : undefined;
}

/** The Attachments an `attachment_create` result made, which the Agent's next reply shows. */
export function createdAttachmentsOfEntry(entry: EntryRecord): AttachmentRef[] | undefined {
  if (!ToolResultEntry.is(entry)) return undefined;
  const result = entry.model?.[0];
  if (
    result?.role !== "toolResult" ||
    (result.toolName !== ATTACHMENT_CREATE_TOOL_NAME && !isAttachDocumentTool(result.toolName)) ||
    result.isError
  ) {
    return undefined;
  }
  return createdAttachmentsOf(result.details);
}

/** Classify one transcript entry, or `undefined` when it is not part of the visible Thread. */
export function projectEntry(entry: EntryRecord): ProjectedEntry | undefined {
  if (entry.kind === ALFRED_INTERRUPTION_ENTRY_KIND) {
    const interruption = interruptionOf(entry.data);
    return interruption === undefined
      ? undefined
      : { kind: "interruption", entryId: entry.id, interruption };
  }
  if (entry.kind === ALFRED_TRIGGER_CARD_ENTRY_KIND) {
    const triggerCard = triggerCardOf(entry.data);
    return triggerCard === undefined
      ? undefined
      : {
          kind: "trigger_card",
          entryId: entry.id,
          messageId: entryMessageId(entry),
          triggerCard,
          createdAt: triggerCard.finishedAt,
        };
  }
  if (entry.kind === ALFRED_TRIGGER_NOTE_ENTRY_KIND) {
    const triggerNote = triggerNoteOf(entry.data);
    return triggerNote === undefined
      ? undefined
      : {
          kind: "trigger_note",
          entryId: entry.id,
          messageId: entryMessageId(entry),
          triggerNote,
          createdAt: triggerNote.scheduledFor,
        };
  }
  if (entry.kind === ALFRED_SURFACE_ACTION_ENTRY_KIND) {
    const ownerMsg = entry.model?.[0];
    const surfaceAction = surfaceActionOf(entry.data);
    if (ownerMsg?.role !== "user" || surfaceAction === undefined) {
      return undefined;
    }
    return {
      kind: "surface_action",
      entryId: entry.id,
      messageId: entryMessageId(entry),
      surfaceAction,
      createdAt: new Date(ownerMsg.timestamp).toISOString(),
    };
  }
  if (
    entry.kind === ALFRED_OWNER_ENTRY_KIND ||
    entry.kind === ALFRED_DELEGATION_ENTRY_KIND ||
    entry.kind === ALFRED_TRIGGER_RUN_ENTRY_KIND ||
    UserEntry.is(entry)
  ) {
    const ownerMsg = entry.model?.[0];
    if (ownerMsg?.role !== "user") {
      return undefined;
    }
    const requestId = extractRequestId(entry.data);
    const attachments = attachmentsOf(entry.data);
    const triggerRun = triggerRunOf(entry.data);
    return {
      kind: "owner",
      entryId: entry.id,
      messageId: entryMessageId(entry),
      text: shownOwnerText(entry.data) ?? extractOwnerText(ownerMsg.content),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      ...(triggerRun !== undefined ? { triggerRun } : {}),
      createdAt: new Date(ownerMsg.timestamp).toISOString(),
    };
  }

  if (ToolResultEntry.is(entry)) {
    const result = entry.model?.[0];
    if (result?.role !== "toolResult" || result.isError) {
      return undefined;
    }
    if (result.toolName === HANDOFF_TOOL_NAME) {
      const handoff = handoffOf(result.details);
      return handoff === undefined
        ? undefined
        : {
            kind: "handoff",
            entryId: entry.id,
            messageId: entryMessageId(entry),
            handoff,
            createdAt: new Date(result.timestamp).toISOString(),
          };
    }
    if (result.toolName === UI_RENDER_TOOL_NAME) {
      const surface = surfaceOf(result.details);
      return surface === undefined
        ? undefined
        : {
            kind: "surface",
            entryId: entry.id,
            messageId: entryMessageId(entry),
            surface,
            createdAt: new Date(result.timestamp).toISOString(),
          };
    }
    if (result.toolName === UI_UPDATE_TOOL_NAME) {
      const surface = surfaceOf(result.details);
      return surface === undefined
        ? undefined
        : {
            kind: "surface_update",
            entryId: entry.id,
            messageId: entryMessageId(entry),
            surface,
            createdAt: new Date(result.timestamp).toISOString(),
          };
    }
    return undefined;
  }

  if (!AssistantEntry.is(entry)) {
    return undefined;
  }
  const assistantMsg = entry.model?.[0];
  if (assistantMsg?.role !== "assistant") {
    return undefined;
  }
  const createdAt = new Date(assistantMsg.timestamp).toISOString();
  const text = extractAssistantText(assistantMsg.content);
  const hasText = text.trim().length > 0;
  const base = { kind: "agent" as const, entryId: entry.id, messageId: entryMessageId(entry) };

  if (assistantMsg.stopReason === "error") {
    const raw = hasText ? text : (assistantMsg.errorMessage ?? "Model request failed.");
    return { ...base, status: "error", text: sanitizeErrorMessage(raw), createdAt };
  }
  if (assistantMsg.stopReason === "aborted") {
    const raw = hasText ? text : (assistantMsg.errorMessage ?? "Response interrupted.");
    return {
      ...base,
      status: "interrupted",
      text: sanitizeErrorMessage(raw, "Response interrupted."),
      createdAt,
    };
  }
  if (assistantMsg.stopReason === "toolUse" && !hasText) {
    return { kind: "agent_tool_use", entryId: entry.id, createdAt };
  }
  return { ...base, status: "complete", text, createdAt };
}

/** The in-progress reply of the active run, if it has produced any text yet. */
export function projectLiveGeneration(live: LiveState | undefined): LiveGeneration | undefined {
  if (live?.run === undefined || live.generation?.message === undefined) {
    return undefined;
  }
  const text = extractAssistantText(live.generation.message.content);
  if (text.length === 0) {
    return undefined;
  }
  const taskId = String(live.run.taskId);
  const attempt = live.generation.attempt;
  return {
    taskId,
    attempt,
    messageId: `live-gen-${taskId}-a${String(attempt)}`,
    text,
    createdAt: new Date(live.generation.message.timestamp).toISOString(),
  };
}

function formatRunFailureMessage(failure: RunFailure, modelsInitError: string | undefined): string {
  if (failure.reason === "no_model" && modelsInitError !== undefined) {
    return sanitizeErrorMessage(modelsInitError, "Model configuration could not be loaded.");
  }
  switch (failure.reason) {
    case "model_error":
    case "no_model":
    case "faulted":
    case "interrupted":
    case "restart_limit":
    case "turn_limit":
      return sanitizeErrorMessage(failure.detail ?? "", "Model request failed.");
    case "aborted":
      return sanitizeErrorMessage(failure.detail ?? "", "Response interrupted.");
    case "reset":
      return "Thread was reset before the response completed.";
    case "orphaned":
      return "Run could not resume after restart.";
    case "nothing_to_answer":
      return "Nothing to answer.";
  }
}

/**
 * The run failure the Thread still has to show, or `undefined` when there is none or the
 * transcript already contains a terminal assistant entry covering it.
 */
export function projectRunFailure(
  live: LiveState | undefined,
  lastTerminalAssistantEntryId: number | undefined,
  modelsInitError: string | undefined,
): PendingRunFailure | undefined {
  const failure = live?.runFailure;
  if (failure === undefined) {
    return undefined;
  }
  const alreadyInTranscript =
    failure.first !== undefined &&
    lastTerminalAssistantEntryId !== undefined &&
    lastTerminalAssistantEntryId >= failure.first;
  if (alreadyInTranscript) {
    return undefined;
  }
  const taskId = String(failure.taskId);
  return {
    taskId,
    messageId: `failure-${taskId}`,
    status:
      failure.reason === "aborted" || failure.reason === "interrupted" ? "interrupted" : "error",
    message: formatRunFailureMessage(failure, modelsInitError),
  };
}

/**
 * Owner messages admitted into the inbox that the Agent has not picked up yet, oldest first. A
 * message leaves this list when a run places it as an Owner entry, or when it is withdrawn.
 */
export function projectQueued(inbox: InboxState | undefined): QueuedMessage[] {
  const queued: QueuedMessage[] = [];
  for (const item of inbox?.items ?? []) {
    if (item.mode === "write" || item.entry?.kind !== ALFRED_OWNER_ENTRY_KIND) {
      continue;
    }
    const requestId = extractRequestId(item.entry.data);
    if (requestId === undefined) {
      continue;
    }
    const attachments = attachmentsOf(item.entry.data);
    queued.push({
      id: `queued-${String(item.id)}`,
      requestId,
      text: shownOwnerText(item.entry.data) ?? extractOwnerText(item.content),
      ...(attachments !== undefined ? { attachments } : {}),
    });
  }
  return queued;
}

/**
 * Applies a projected `surface`, `surface_update`, or `surface_action` entry to the current
 * `surfaceId -> A2uiSurface` map, returning the resulting Surface when one was created or updated.
 */
export function applySurfaceProjection(
  surfaces: Map<string, A2uiSurface>,
  projected: ProjectedEntry,
): A2uiSurface | undefined {
  if (projected.kind === "surface" || projected.kind === "surface_update") {
    surfaces.set(projected.surface.surfaceId, projected.surface);
    return projected.surface;
  }
  if (projected.kind === "surface_action") {
    const existing = surfaces.get(projected.surfaceAction.surfaceId);
    if (existing === undefined) return undefined;
    const updated: A2uiSurface = {
      ...existing,
      dataModel: {
        ...existing.dataModel,
        ...projected.surfaceAction.dataModel,
      },
    };
    surfaces.set(updated.surfaceId, updated);
    return updated;
  }
  return undefined;
}

/** Scans projected entries in chronological order for the latest state of `surfaceId`. */
export function latestSurfaceOf(
  entries: readonly EntryRecord[],
  surfaceId: string,
): A2uiSurface | undefined {
  const surfaces = new Map<string, A2uiSurface>();
  for (const entry of entries) {
    const projected = projectEntry(entry);
    if (projected !== undefined) applySurfaceProjection(surfaces, projected);
  }
  return surfaces.get(surfaceId);
}
