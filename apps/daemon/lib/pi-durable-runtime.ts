import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  type Models,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  Harness,
  LiveDoc,
  ToolResultEntry,
  UserEntry,
  createRegistry,
  defineDoc,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type HarnessSettings,
  type InboxState,
  type LiveState,
  type ModelRef,
  type SubmissionRecord,
  type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  DEFAULT_MAIN_THREAD_ID,
  type A2uiSurface,
  type AgentActivity,
  type AttachmentRef,
  type DeltaEvent,
  type Interruption,
  type QueuedMessage,
  type ThreadMessage,
  type ThreadSnapshot,
  type UncertainCall,
  type ThreadStatus,
  type TriggerResultCard,
  type TriggerNoteCard,
  type TriggerRunCard,
} from "@alfred/protocol";
import {
  MAIN_AGENT_ID,
  loadMainAgentDefinition,
  type AgentOrigin,
  type ProfileAgent,
} from "./agent-config.ts";
import { createLocalAgentProvider, type LocalAgentModel } from "./local-agent-model.ts";
import {
  AgentRuntimeError,
  type AgentRuntime,
  type RequestCancellation,
  type DelegatedQuestion,
  type FollowUpRunInput,
  type RecordInterruptionInput,
  type RecordSpokenExchangeInput,
  type RecordSpokenExchangeResult,
  type SubmitInput,
  type SubmitResult,
  type SurfaceActionInput,
  type ThreadDeltaEvent,
  type ThreadSubscription,
  type TriggerRunInput,
  type TriggerRunOutcome,
} from "./agent-runtime.ts";
import { isTriggerThread } from "./triggers.ts";
import type { TriggerManager } from "./trigger-manage.ts";
import { createTriggerTools, presentTriggerCall } from "./trigger-tools.ts";
import { publicFollowUp, type FollowUpStore } from "./follow-ups.ts";
import { createFollowUpTool } from "./follow-up-tool.ts";
import {
  ALFRED_DELEGATION_ENTRY_KIND,
  ALFRED_INTERRUPTION_ENTRY_KIND,
  ALFRED_OWNER_ENTRY_KIND,
  ALFRED_SURFACE_ACTION_ENTRY_KIND,
  ALFRED_TRIGGER_CARD_ENTRY_KIND,
  ALFRED_TRIGGER_NOTE_ENTRY_KIND,
  ALFRED_TRIGGER_RUN_ENTRY_KIND,
  applySurfaceProjection,
  declaredWriteOf,
  extractRequestId,
  interruptionNote,
  interruptionOf,
  latestSurfaceOf,
  triggerCardOf,
  triggerCardsNote,
  type DeclaredSurfaceWrite,
  type InterruptionRecord,
  createdAttachmentsOfEntry,
  projectEntry,
  projectLiveGeneration,
  projectQueued,
  projectRunFailure,
} from "./pi-projection.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";
import { MODEL_CANNOT_SEE_IMAGES, toRef, type AttachmentStore } from "./attachments.ts";
import type { ConnectorAttachments } from "./paperless-tools.ts";
import type { AgentEnvironment } from "./environment.ts";
import { createSearxngConnector } from "./searxng.ts";
import {
  UNTRUSTED_DATA_INSTRUCTIONS,
  untrustedData,
  type ConnectorExtension,
} from "./remote-connectors.ts";
import { createShoppingListTools } from "./shopping-list-tools.ts";
import type { ProfileStore } from "./profiles.ts";
import type { ApprovalStore } from "./approvals.ts";
import { ApprovalAnswered, createApprovalGate, isApprovalRefusal } from "./approval-gate.ts";
import { createSaveNoteTool, type DemoNoteStore } from "./demo-note-tool.ts";
import {
  DELEGATE_TOOL_NAME,
  DelegationSettled,
  createDelegateTool,
  delegateCallDetails,
  delegateRequestId,
  delegatedThreadId,
  type DelegatedAnswer,
  type DelegatedToolResult,
  type Delegation,
  type DelegationOutcome,
} from "./delegation.ts";
import { createHandoffTool } from "./handoff-tool.ts";
import { createSurfaceTool } from "./surface-tool.ts";
import {
  SPOKEN_REQUEST_NOTE,
  VOICE_SUMMARY_TOOL_NAME,
  createVoiceSummaryTool,
  voiceSummaryDetailsOf,
} from "./voice-summary-tool.ts";
import { createAttachmentTools } from "./attachment-tools.ts";
import { createNotifyExtension } from "./notify-tool.ts";
import { agentActivity } from "./activity.ts";

const ENTRY_SCAN_PAGE_SIZE = 256;
const WATCH_WINDOW_MIN = 200;
const WATCH_WINDOW_MAX = 400;

/** A Subagent's delegated Threads: each Thread id with the conversation that holds it. */
const DelegatedThreads = defineDoc<{ threads: Record<string, number> }>({
  kind: "alfred.delegated-threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => true,
});

export interface AgentModelRef {
  provider: string;
  modelId: string;
}

export interface AgentRetryOptions {
  enabled?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxAgentDelayMs?: number;
}

export interface AgentProgressOptions {
  partialIntervalMs?: number;
  outputIntervalMs?: number;
  persistWithinMs?: number;
}

export interface PiDurableAgentRuntimeOptions {
  sqlitePath: string;
  /**
   * The Agent this runtime serves, with its definition and Thread. Without it, the runtime serves a
   * Main Agent loaded from `agentDefinitionPath`/`agentsDir` in the `threadId` Thread.
   */
  agent?: Pick<ProfileAgent, "id" | "threadId" | "definition" | "subagents"> & {
    /** A Main Agent's way to its Profile's Subagents; with it, the Agent gets the `delegate` Tool. */
    delegation?: Delegation;
    /**
     * A Main Agent's way to manage its Profile's Triggers; with it, the Agent has the `trigger_*`
     * Tools in chat. A Subagent never gets them, and a Trigger's own runs don't either.
     */
    triggerManager?: TriggerManager;
    /** The remote Connectors' Tools the Agent may use; their results reach it as untrusted data. */
    connectorTools?: readonly ConnectorExtension[];
    /**
     * The Connector extensions the Agent may have now, and a way to hear when they change: a
     * runtime built before a Connector came back, or before its server listed a new Tool, picks the
     * change up for its next request. Without them, `connectorTools` is all the runtime gets.
     */
    currentConnectorTools?: () => readonly ConnectorExtension[];
    onConnectorToolsChange?: (listener: () => void) => () => void;
    connectorAttachmentTools?: (attachments: ConnectorAttachments) => readonly ConnectorExtension[];
  };
  threadId?: string;
  agentDefinitionPath?: string;
  modelSpec?: string;
  agentsDir?: string;
  models?: Models | (() => Models | Promise<Models>);
  model?: AgentModelRef;
  localModel?: LocalAgentModel;
  retry?: AgentRetryOptions;
  progress?: AgentProgressOptions;
  sqlitePrefix?: string;
  /**
   * The Agent's own Environment. Its Connectors' Tools are installed and run in it; an Agent without
   * one has no Connectors.
   */
  environment?: AgentEnvironment;
  shoppingLists?: { store: ProfileStore; profileId: string };
  /** Park gated Tool calls for this Profile's Approval, and, with `notes`, give the Agent the fake demo Tools. */
  approvals?: { store: ApprovalStore; notes?: DemoNoteStore; profileId: string };
  /**
   * Notes a Trigger run's `notify` call for its Thread; with it, the Agent has the `notify` Tool in
   * Trigger Threads only. Returns whether a run took the note.
   */
  triggerNotices?: (threadId: string, title: string, text: string | undefined) => boolean;
  /** The Profile's Attachments, which the Agent lists and reads with its built-in Tools. */
  attachments?: { store: AttachmentStore; profileId: string };
  /** One-time Follow-ups, giving both Main Agents and Subagents the `follow_up` Tool. */
  followUps?: { store: FollowUpStore; profileId: string; now?: () => number };
}

/** The Agent's instructions, with the rule for Connector results when it has remote Connectors. */
function withConnectorInstructions(instructions: string, hasConnectors: boolean): string | null {
  if (!hasConnectors) return instructions.length > 0 ? instructions : null;
  return instructions.length > 0
    ? `${instructions}\n\n${UNTRUSTED_DATA_INSTRUCTIONS}`
    : UNTRUSTED_DATA_INSTRUCTIONS;
}

interface NativeProviderRegistry {
  registerNativeProvider(provider: Provider): void;
}

/** What the Agent is asked at the start of a Trigger run, when nobody is in the conversation. */
function triggerRunPrompt(card: TriggerRunCard, instructions: string): string {
  const { event } = card;
  const why =
    event !== undefined
      ? `because of the event "${event.name}"`
      : card.reason === "scheduled"
        ? "on its schedule"
        : "because it was asked to run now";
  return [
    `The Trigger "${card.triggerName}" started this run ${why}.`,
    "Nobody is reading along right now, so don't ask questions: do the work and end with your result.",
    "You can call ui_render and ui_update (Risk level: read) to present interactive checklists, tables, and summaries in this Trigger's Thread.",
    "If something needs the Profile's attention, call the notify Tool with a short title and text.",
    ...(event === undefined || event.items.length === 0
      ? []
      : [
          "",
          `The event brought ${String(event.items.length)} item(s), from a System of record:`,
          untrustedData(
            event.connectorName ?? "Webhook",
            event.items
              .map((item) =>
                [
                  `- ${item.title}`,
                  ...(item.at === undefined ? [] : [` (at ${item.at})`]),
                  ...(item.detail === undefined ? [] : [`: ${item.detail}`]),
                ].join(""),
              )
              .join("\n"),
          ),
          UNTRUSTED_DATA_INSTRUCTIONS,
        ]),
    "",
    "Instructions:",
    instructions,
  ].join("\n");
}

function isModelRuntime(models: Models): models is Models & NativeProviderRegistry {
  return (
    "registerNativeProvider" in models &&
    typeof (models as Partial<NativeProviderRegistry>).registerNativeProvider === "function"
  );
}

/** Offer the local model next to the hosted ones; the Agent's model spec chooses between them. */
function addProvider(models: Models, provider: Provider): void {
  if (isModelRuntime(models)) models.registerNativeProvider(provider);
  else if (isMutable(models)) models.setProvider(provider);
  else throw new Error("The local Agent model needs a Models collection that accepts providers.");
}

function isMutable(models: Models): models is MutableModels {
  return "setProvider" in models;
}

function resolveModelRef(spec: string | undefined, models: Models): ModelRef | undefined {
  if (spec === undefined) {
    return undefined;
  }
  const trimmed = spec.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex > 0 && slashIndex < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slashIndex),
      modelId: trimmed.slice(slashIndex + 1),
    };
  }
  const match = models.getModels().find((candidate) => candidate.id === trimmed);
  if (match !== undefined) {
    return { provider: match.provider, modelId: match.id };
  }
  return { provider: "unconfigured", modelId: trimmed };
}

function mapEntriesToMessages(
  entries: readonly EntryRecord[],
  live: LiveState | undefined,
  modelsInitError: string | undefined,
): ThreadMessage[] {
  const messages: ThreadMessage[] = [];
  const surfaces = new Map<string, A2uiSurface>();
  const surfaceMessageIndices = new Map<string, number>();
  let lastTerminalAssistantEntryId: number | undefined;
  let lastCreatedAt: string | undefined;
  /** Attachments the Agent created since its last reply, which its next reply shows. */
  let created: AttachmentRef[] = [];

  for (const entry of entries) {
    created.push(...(createdAttachmentsOfEntry(entry) ?? []));
    const projected = projectEntry(entry);
    if (projected === undefined || projected.kind === "interruption") {
      continue;
    }
    lastCreatedAt = projected.createdAt;
    if (projected.kind === "owner") {
      messages.push({
        id: projected.messageId,
        role: "owner",
        text: projected.text,
        status: "complete",
        ...(projected.requestId !== undefined ? { requestId: projected.requestId } : {}),
        ...(projected.attachments !== undefined ? { attachments: projected.attachments } : {}),
        ...(projected.triggerRun !== undefined ? { triggerRun: projected.triggerRun } : {}),
        createdAt: projected.createdAt,
      });
    } else if (projected.kind === "handoff") {
      messages.push({
        id: projected.messageId,
        role: "agent",
        text: "",
        status: "complete",
        handoff: projected.handoff,
        createdAt: projected.createdAt,
      });
    } else if (projected.kind === "surface") {
      applySurfaceProjection(surfaces, projected);
      surfaceMessageIndices.set(projected.surface.surfaceId, messages.length);
      messages.push({
        id: projected.messageId,
        role: "agent",
        text: "",
        status: "complete",
        surface: projected.surface,
        createdAt: projected.createdAt,
      });
    } else if (projected.kind === "surface_update" || projected.kind === "surface_action") {
      const updated = applySurfaceProjection(surfaces, projected);
      const targetId =
        projected.kind === "surface_update"
          ? projected.surface.surfaceId
          : projected.surfaceAction.surfaceId;
      const idx = surfaceMessageIndices.get(targetId);
      if (updated !== undefined && idx !== undefined) {
        const existingMsg = messages[idx];
        if (existingMsg !== undefined) {
          messages[idx] = { ...existingMsg, surface: updated };
        }
      }
    } else if (projected.kind === "trigger_note") {
      messages.push({
        id: projected.messageId,
        role: "agent",
        text: projected.triggerNote.text,
        status: "complete",
        triggerNote: projected.triggerNote,
        createdAt: projected.createdAt,
      });
    } else if (projected.kind === "trigger_card") {
      messages.push({
        id: projected.messageId,
        role: "agent",
        text: projected.triggerCard.text,
        status: "complete",
        triggerCard: projected.triggerCard,
        createdAt: projected.createdAt,
      });
    } else if (projected.kind === "agent") {
      lastTerminalAssistantEntryId = projected.entryId;
      messages.push({
        id: projected.messageId,
        role: "agent",
        text: projected.text,
        status: projected.status,
        ...(projected.status === "complete" && created.length > 0 ? { attachments: created } : {}),
        createdAt: projected.createdAt,
      });
      if (projected.status === "complete") created = [];
    }
  }

  const generation = projectLiveGeneration(live);
  if (generation !== undefined) {
    messages.push({
      id: generation.messageId,
      role: "agent",
      text: generation.text,
      status: "streaming",
      createdAt: generation.createdAt,
    });
  }

  const failure = projectRunFailure(live, lastTerminalAssistantEntryId, modelsInitError);
  if (failure !== undefined) {
    messages.push({
      id: failure.messageId,
      role: "agent",
      text: failure.message,
      status: failure.status,
      createdAt: lastCreatedAt ?? new Date().toISOString(),
    });
  }

  return messages;
}

function deriveThreadStatus(live: LiveState | undefined): ThreadStatus {
  if (live?.run !== undefined) {
    return "streaming";
  }
  if (live?.runFailure !== undefined) {
    return "error";
  }
  return "idle";
}

function sameQueued(a: readonly QueuedMessage[], b: readonly QueuedMessage[]): boolean {
  return a.length === b.length && a.every((message, index) => message.id === b[index]?.id);
}

async function readAllEntries(conversation: Conversation): Promise<EntryRecord[]> {
  const entries: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(
      { order: "ascending" },
      ENTRY_SCAN_PAGE_SIZE,
      cursor,
      BACKGROUND_CONTEXT,
    );
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return entries;
}

function buildHarnessSettings(
  retry: AgentRetryOptions | undefined,
  progress: AgentProgressOptions | undefined,
): HarnessSettings | undefined {
  if (retry === undefined && progress === undefined) {
    return undefined;
  }
  return {
    ...(retry !== undefined
      ? {
          retry: {
            ...(retry.enabled !== undefined ? { enabled: retry.enabled } : {}),
            ...(retry.maxRetries !== undefined ? { maxRetries: retry.maxRetries } : {}),
            ...(retry.baseDelayMs !== undefined ? { baseDelayMs: retry.baseDelayMs } : {}),
            ...(retry.maxAgentDelayMs !== undefined
              ? { maxAgentDelayMs: retry.maxAgentDelayMs }
              : {}),
          },
        }
      : {}),
    ...(progress !== undefined
      ? {
          progress: {
            ...(progress.partialIntervalMs !== undefined
              ? { partialIntervalMs: progress.partialIntervalMs }
              : {}),
            ...(progress.outputIntervalMs !== undefined
              ? { outputIntervalMs: progress.outputIntervalMs }
              : {}),
            ...(progress.persistWithinMs !== undefined
              ? { persistWithinMs: progress.persistWithinMs }
              : {}),
          },
        }
      : {}),
  };
}

interface ActiveGenerationState {
  taskId: string;
  attempt: number;
  messageId: string;
  emittedText: string;
}

/** Create a Pi Durable-backed `AgentRuntime` for the Main Agent persisted in SQLite. */
export async function createPiDurableAgentRuntime(
  options: PiDurableAgentRuntimeOptions,
): Promise<AgentRuntime> {
  const mainThreadId = options.threadId ?? options.agent?.threadId ?? DEFAULT_MAIN_THREAD_ID;
  const agentId = options.agent?.id ?? MAIN_AGENT_ID;
  const agentDef =
    options.agent?.definition ??
    loadMainAgentDefinition({
      ...(options.agentDefinitionPath !== undefined
        ? { explicitPath: options.agentDefinitionPath }
        : {}),
      ...(options.agentsDir !== undefined ? { agentsDir: options.agentsDir } : {}),
    });
  const origin: AgentOrigin = { agentId, agentName: agentDef.name, threadId: mainThreadId };

  if (options.sqlitePath !== ":memory:") {
    mkdirSync(dirname(options.sqlitePath), { recursive: true });
  }
  const localProvider =
    options.localModel === undefined ? undefined : createLocalAgentProvider(options.localModel);
  let currentModels: Models = createModels();
  let modelsInitialized = false;
  let modelsInitError: string | undefined;
  const modelsSource =
    options.models ??
    (async () => {
      const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
      return ModelRuntime.create();
    });
  function useModels(models: Models): void {
    if (localProvider !== undefined) addProvider(models, localProvider);
    currentModels = models;
    modelsInitialized = true;
    modelsInitError = undefined;
  }
  async function ensureModelsLoaded(): Promise<void> {
    if (modelsInitialized) {
      return;
    }
    if (typeof modelsSource !== "function") {
      useModels(modelsSource);
      return;
    }
    try {
      useModels(await modelsSource());
    } catch (error) {
      modelsInitError = sanitizeErrorMessage(
        error instanceof Error ? error.message : String(error),
        "Model runtime initialization failed.",
      );
    }
  }

  await ensureModelsLoaded();

  const storage = await openNodeSqliteStorage(
    options.sqlitePath,
    options.sqlitePrefix !== undefined ? { prefix: options.sqlitePrefix } : undefined,
  );

  const settings = buildHarnessSettings(options.retry, options.progress);
  const environment = options.environment;
  const searxng = environment?.connectors.includes("SearXNG")
    ? createSearxngConnector(environment)
    : undefined;
  const registry = createRegistry();
  /** The Thread each open conversation serves; calls in an unlisted one belong to the Agent's own. */
  const conversationThreads = new Map<string, string>();
  const conversationsById = new Map<string, Conversation>();
  const unattendedThreads = new Map<string, number>();
  const enterUnattended = (threadId: string) => {
    unattendedThreads.set(threadId, (unattendedThreads.get(threadId) ?? 0) + 1);
  };
  const leaveUnattended = (threadId: string) => {
    const count = unattendedThreads.get(threadId) ?? 0;
    if (count <= 1) unattendedThreads.delete(threadId);
    else unattendedThreads.set(threadId, count - 1);
  };
  const isUnattended = (threadId: string) =>
    isTriggerThread(threadId) || (unattendedThreads.get(threadId) ?? 0) > 0;
  const threadOf = (conversationId: string) => conversationThreads.get(conversationId);
  if (options.shoppingLists !== undefined) {
    registry.install(
      createShoppingListTools(
        options.shoppingLists.store,
        options.shoppingLists.profileId,
        origin,
        threadOf,
      ),
    );
  }
  if (searxng !== undefined) {
    registry.install(searxng.extension);
  }
  const connectorTools = options.agent?.connectorTools ?? [];
  /** The Connector extensions installed now, by name, so a change can replace and remove them. */
  const installedConnectorExtensions = new Map<string, ConnectorExtension>();
  let connectorAttachmentHost: ConnectorAttachments | undefined;
  function syncConnectorExtensions(): void {
    const wanted = [
      ...(options.agent?.currentConnectorTools?.() ?? connectorTools),
      ...(connectorAttachmentHost === undefined
        ? []
        : (options.agent?.connectorAttachmentTools?.(connectorAttachmentHost) ?? [])),
    ];
    const names = new Set(wanted.map((extension) => extension.name));
    for (const [name, extension] of [...installedConnectorExtensions]) {
      if (names.has(name)) continue;
      registry.uninstall(extension);
      installedConnectorExtensions.delete(name);
    }
    for (const extension of wanted) {
      registry.install(extension);
      installedConnectorExtensions.set(extension.name, extension);
    }
  }
  syncConnectorExtensions();
  const stopConnectorChanges = options.agent?.onConnectorToolsChange?.(syncConnectorExtensions);
  if (options.attachments !== undefined) {
    const { store, profileId } = options.attachments;
    const reader = { agentId, isMain: agentId === MAIN_AGENT_ID };
    connectorAttachmentHost = {
      read: (id) => {
        const file = store.fileFor(profileId, reader, id);
        return file === undefined ? undefined : { name: file.attachment.name, bytes: file.bytes };
      },
      create: async (conversationId, name, bytes, mediaTypeHint) => {
        const threadId = threadOf(conversationId) ?? mainThreadId;
        return toRef(
          await store.add(profileId, {
            name,
            mediaType: mediaTypeHint,
            bytes,
            source: "agent",
            agentId,
            threadId,
          }),
        );
      },
    };
    syncConnectorExtensions();

    registry.install(
      createAttachmentTools(
        options.attachments.store,
        options.attachments.profileId,
        { agentId, isMain: agentId === MAIN_AGENT_ID },
        () => modelSeesImages(),
        environment !== undefined,
        (conversationId) => threadOf(conversationId) ?? mainThreadId,
      ),
    );
  }
  async function resolveConversation(conversationId: string): Promise<Conversation | undefined> {
    const cached = conversationsById.get(conversationId);
    if (cached !== undefined) return cached;
    const numericId = Number(conversationId);
    if (!Number.isInteger(numericId)) return undefined;
    return harness.conversation(numericId as ConversationId, BACKGROUND_CONTEXT);
  }

  /** Tracks which single `callKey` claimed each Surface action entry's one-shot write consent. */
  const claimedSurfaceWrites = new Map<number, string>();

  // Every Agent can render and update general A2UI Surfaces in-place in its Thread.
  registry.install(
    createSurfaceTool(async (surfaceId, conversationId) => {
      const target = await resolveConversation(conversationId);
      if (target === undefined) return undefined;
      return latestSurfaceOf(await readAllEntries(target), surfaceId);
    }),
  );
  // Every Agent can say how its answer to a spoken request should be spoken in Voice mode.
  registry.install(createVoiceSummaryTool());
  // Only a Main Agent suggests a Handoff, to any of its Profile's Subagents.
  const handoffTargets = agentId === MAIN_AGENT_ID ? (options.agent?.subagents ?? []) : [];
  if (handoffTargets.length > 0) {
    const attachmentOptions = options.attachments;
    registry.install(
      createHandoffTool(
        handoffTargets,
        attachmentOptions === undefined
          ? undefined
          : {
              canRead: (id) =>
                attachmentOptions.store.readFor(
                  attachmentOptions.profileId,
                  { agentId, isMain: true },
                  id,
                ) !== undefined,
              grant: (subagentId, ids) => {
                attachmentOptions.store.grant(attachmentOptions.profileId, subagentId, ids);
              },
            },
      ),
    );
  }
  if (options.followUps !== undefined) {
    registry.install(
      createFollowUpTool({
        store: options.followUps.store,
        profileId: options.followUps.profileId,
        agentId,
        defaultThreadId: mainThreadId,
        threadOf,
        now: options.followUps.now ?? Date.now,
      }),
    );
  }
  const triggerManager = agentId === MAIN_AGENT_ID ? options.agent?.triggerManager : undefined;
  const triggerToolsExtension =
    triggerManager === undefined || options.approvals === undefined
      ? undefined
      : createTriggerTools(triggerManager, options.approvals.profileId);
  if (triggerToolsExtension !== undefined) registry.install(triggerToolsExtension);
  if (options.approvals !== undefined) {
    const { store, notes, profileId } = options.approvals;
    if (notes !== undefined) registry.install(createSaveNoteTool(notes, profileId, agentId));
    registry.install(
      createApprovalGate({
        store,
        profileId,
        origin,
        threadOf,
        isUnattended,
        tools: { get: (name) => store.catalog.gated(name) },
        surfaceConsent: async ({ conversationId, callKey, tool, risk }) => {
          if (risk !== "write") return false;
          const target = await resolveConversation(conversationId);
          if (target === undefined) return false;
          const entries = await readAllEntries(target);
          let latestUserTurn: EntryRecord | undefined;
          const completedToolsSinceTurn = new Set<string>();
          for (let i = entries.length - 1; i >= 0; i -= 1) {
            const entry = entries[i];
            if (entry === undefined) continue;
            if (ToolResultEntry.is(entry)) {
              const res = entry.model?.[0];
              if (res?.role === "toolResult" && !res.isError) {
                completedToolsSinceTurn.add(res.toolName);
              }
              continue;
            }
            if (
              entry.kind === ALFRED_SURFACE_ACTION_ENTRY_KIND ||
              entry.kind === ALFRED_OWNER_ENTRY_KIND ||
              entry.kind === ALFRED_DELEGATION_ENTRY_KIND ||
              entry.kind === ALFRED_TRIGGER_RUN_ENTRY_KIND ||
              UserEntry.is(entry)
            ) {
              latestUserTurn = entry;
              break;
            }
          }
          if (latestUserTurn?.kind !== ALFRED_SURFACE_ACTION_ENTRY_KIND) return false;
          const declared = declaredWriteOf(latestUserTurn.data);
          if (declared === undefined || declared.tool !== tool) return false;
          if (completedToolsSinceTurn.has(tool)) return false;
          const claimed = claimedSurfaceWrites.get(latestUserTurn.id);
          if (claimed !== undefined && claimed !== callKey) return false;
          const route = store.route(profileId, tool, risk, false);
          if (route.ask && (route.risk !== "write" || route.deciderId !== profileId)) return false;
          claimedSurfaceWrites.set(latestUserTurn.id, callKey);
          return true;
        },
        ...(triggerManager === undefined
          ? {}
          : {
              present: (tool: string, args: Record<string, unknown>) =>
                presentTriggerCall(triggerManager, profileId, tool, args),
            }),
        ...(options.attachments !== undefined ? { attachments: options.attachments.store } : {}),
      }),
    );
  }
  const notifyExtension =
    options.triggerNotices === undefined
      ? undefined
      : createNotifyExtension(options.triggerNotices, threadOf);
  if (notifyExtension !== undefined) registry.install(notifyExtension);
  const delegation = options.agent?.delegation;
  if (agentId === MAIN_AGENT_ID && delegation !== undefined && delegation.subagents.length > 0) {
    const attachmentOptions = options.attachments;
    registry.install(
      createDelegateTool(
        delegation,
        mainThreadId,
        attachmentOptions === undefined
          ? undefined
          : (id) =>
              attachmentOptions.store.readFor(
                attachmentOptions.profileId,
                { agentId, isMain: true },
                id,
              ) !== undefined,
      ),
    );
  }
  const harness = await Harness.open(
    storage,
    {
      models: () => currentModels,
      registry,
      ...(environment?.executionEnv !== undefined
        ? { env: () => environment.executionEnv?.() }
        : {}),
      ...(settings !== undefined ? { settings } : {}),
    },
    BACKGROUND_CONTEXT,
  );

  const conversation = await harness.root(BACKGROUND_CONTEXT);

  const configuredModel =
    options.model ?? resolveModelRef(options.modelSpec ?? agentDef.model, currentModels);

  const agentChange: AgentChange = {
    instructions: withConnectorInstructions(
      agentDef.instructions,
      connectorTools.length > 0 || options.agent?.onConnectorToolsChange !== undefined,
    ),
    model: configuredModel ?? null,
  };
  /** Chat Threads never get `notify`: only a Trigger's Thread selects its extension. */
  const chatAgentChange: AgentChange =
    notifyExtension === undefined
      ? agentChange
      : { ...agentChange, extensions: { remove: [notifyExtension] } };
  /** A Trigger's unattended runs never manage Triggers themselves. */
  const triggerRunAgentChange: AgentChange =
    triggerToolsExtension === undefined
      ? agentChange
      : { ...agentChange, extensions: { remove: [triggerToolsExtension] } };
  await conversation.configure(chatAgentChange, BACKGROUND_CONTEXT);

  /** Whether the Agent's model takes images; an unknown model is left to fail its run as before. */
  function modelSeesImages(): boolean {
    if (configuredModel === undefined) return true;
    const model = currentModels
      .getModels()
      .find(
        (candidate) =>
          candidate.provider === configuredModel.provider &&
          candidate.id === configuredModel.modelId,
      );
    return model === undefined || model.input.includes("image");
  }

  /** One Thread this runtime serves: a conversation of its Harness, projected into Thread terms. */
  /** The interruption as the protocol carries it, without the sentence only the Agent is told. */
  function toInterruption(record: InterruptionRecord): Interruption {
    return {
      requestId: record.requestId,
      afterSentence: record.afterSentence,
      offset: record.offset,
    };
  }

  interface ThreadView {
    threadId: string;
    conversation: Conversation;
    snapshot(): ThreadSnapshot;
    subscribe(listener: (delta: ThreadDeltaEvent) => void): ThreadSubscription;
    emit(event: DeltaEvent): void;
    stop(): Promise<void>;
  }

  /** What this Agent is doing in a conversation, naming its Subagents as the Profile does. */
  function activityOf(live: LiveState | undefined): AgentActivity | undefined {
    return agentActivity(
      agentId,
      live,
      (id) =>
        delegation?.subagentName?.(id) ??
        delegation?.subagents.find((subagent) => subagent.id === id)?.name,
      options.approvals?.store.catalog,
    );
  }

  /** Every view's change, for `waitForIdle`. */
  const changeListeners = new Set<() => void>();

  async function openThreadView(conversation: Conversation, threadId: string): Promise<ThreadView> {
    const watch = await conversation.watch(BACKGROUND_CONTEXT, {
      min: WATCH_WINDOW_MIN,
      max: WATCH_WINDOW_MAX,
    });

    conversationThreads.set(String(conversation.id), threadId);
    conversationsById.set(String(conversation.id), conversation);
    let cachedEntries: EntryRecord[] =
      watch.value.before !== undefined
        ? await readAllEntries(conversation)
        : [...watch.value.entries];
    let cachedLive = watch.value.docs["pi.live"] as LiveState | undefined;
    let cachedQueued: QueuedMessage[] = projectQueued(
      watch.value.docs["pi.inbox"] as InboxState | undefined,
    );

    const listeners = new Set<(delta: ThreadDeltaEvent) => void>();
    let seq = 0;
    let lastProcessedEntryId = 0;
    let lastTerminalAssistantEntryId: number | undefined;
    let lastCreatedAt: string | undefined;
    let activeGeneration: ActiveGenerationState | undefined;
    let lastEmittedFailureTaskId: string | undefined;
    let cachedActivity = activityOf(cachedLive);
    /** Attachments the Agent created since its last reply, which its next reply shows. */
    let createdAttachments: AttachmentRef[] = [];
    const surfaces = new Map<string, A2uiSurface>();

    // Seed state from persisted transcript before starting the live watcher.
    for (const entry of cachedEntries) {
      lastProcessedEntryId = Math.max(lastProcessedEntryId, entry.id);
      createdAttachments.push(...(createdAttachmentsOfEntry(entry) ?? []));
      const projected = projectEntry(entry);
      if (projected === undefined || projected.kind === "interruption") {
        continue;
      }
      applySurfaceProjection(surfaces, projected);
      lastCreatedAt = projected.createdAt;
      if (projected.kind === "owner") {
        continue;
      }
      if (projected.kind === "agent") {
        lastTerminalAssistantEntryId = projected.entryId;
        if (projected.status === "complete") createdAttachments = [];
      }
    }
    const seededGeneration = projectLiveGeneration(cachedLive);
    if (seededGeneration !== undefined) {
      activeGeneration = {
        taskId: seededGeneration.taskId,
        attempt: seededGeneration.attempt,
        messageId: seededGeneration.messageId,
        emittedText: seededGeneration.text,
      };
    }
    if (cachedLive?.runFailure !== undefined) {
      lastEmittedFailureTaskId = String(cachedLive.runFailure.taskId);
    }

    function emitDelta(event: DeltaEvent): void {
      seq += 1;
      const payload: ThreadDeltaEvent = {
        threadId,
        seq,
        event,
      };
      for (const listener of listeners) {
        listener(payload);
      }
      for (const changed of changeListeners) {
        changed();
      }
    }

    function processViewChange(
      entries: readonly EntryRecord[],
      before: number | undefined,
      live: LiveState | undefined,
      inbox: InboxState | undefined,
    ): void {
      if (entries.length > 0) {
        const firstId = entries[0]?.id;
        if (firstId !== undefined) {
          cachedEntries = [...cachedEntries.filter((entry) => entry.id < firstId), ...entries];
        }
      } else if (before === undefined) {
        cachedEntries = [];
      }
      cachedLive = live;

      for (const entry of entries) {
        if (entry.id <= lastProcessedEntryId) {
          continue;
        }
        lastProcessedEntryId = entry.id;

        createdAttachments.push(...(createdAttachmentsOfEntry(entry) ?? []));
        const projected = projectEntry(entry);
        if (projected === undefined) {
          continue;
        }
        if (projected.kind === "interruption") {
          emitDelta({ kind: "interrupted", interruption: toInterruption(projected.interruption) });
          continue;
        }
        lastCreatedAt = projected.createdAt;

        if (projected.kind === "owner") {
          emitDelta({
            kind: "turn_start",
            messageId: projected.messageId,
            role: "owner",
            text: projected.text,
            ...(projected.requestId !== undefined ? { requestId: projected.requestId } : {}),
            ...(projected.attachments !== undefined ? { attachments: projected.attachments } : {}),
            ...(projected.triggerRun !== undefined ? { triggerRun: projected.triggerRun } : {}),
            createdAt: projected.createdAt,
          });
          emitDelta({
            kind: "turn_finish",
            messageId: projected.messageId,
            status: "complete",
          });
          continue;
        }

        if (projected.kind === "handoff") {
          emitDelta({
            kind: "handoff",
            messageId: projected.messageId,
            handoff: projected.handoff,
            createdAt: projected.createdAt,
          });
          continue;
        }

        if (projected.kind === "surface") {
          applySurfaceProjection(surfaces, projected);
          emitDelta({
            kind: "surface",
            messageId: projected.messageId,
            surface: projected.surface,
            createdAt: projected.createdAt,
          });
          continue;
        }

        if (projected.kind === "surface_update" || projected.kind === "surface_action") {
          const updated = applySurfaceProjection(surfaces, projected);
          if (updated !== undefined) {
            emitDelta({
              kind: "surface_update",
              surface: updated,
              updatedAt: projected.createdAt,
            });
          }
          continue;
        }

        if (projected.kind === "trigger_note") {
          emitDelta({
            kind: "trigger_note",
            messageId: projected.messageId,
            triggerNote: projected.triggerNote,
            createdAt: projected.createdAt,
          });
          continue;
        }

        if (projected.kind === "trigger_card") {
          emitDelta({
            kind: "trigger_card",
            messageId: projected.messageId,
            triggerCard: projected.triggerCard,
            createdAt: projected.createdAt,
          });
          continue;
        }

        if (projected.kind === "agent_tool_use") {
          if (activeGeneration !== undefined) {
            emitDelta({
              kind: "turn_finish",
              messageId: activeGeneration.messageId,
              status: "complete",
            });
            activeGeneration = undefined;
          }
          continue;
        }

        const messageId = activeGeneration?.messageId ?? projected.messageId;
        if (activeGeneration === undefined) {
          emitDelta({
            kind: "turn_start",
            messageId,
            role: "agent",
            createdAt: projected.createdAt,
          });
        }

        if (projected.status === "complete") {
          const alreadyEmitted = activeGeneration?.emittedText ?? "";
          const remaining = projected.text.startsWith(alreadyEmitted)
            ? projected.text.slice(alreadyEmitted.length)
            : projected.text;
          if (createdAttachments.length > 0) {
            // A turn_start carries the Attachments, and a repeated one restarts the message with
            // its whole text, so this one is the message as it will stay.
            emitDelta({
              kind: "turn_start",
              messageId,
              role: "agent",
              text: projected.text,
              attachments: createdAttachments,
              createdAt: projected.createdAt,
            });
            createdAttachments = [];
          } else if (remaining.length > 0) {
            emitDelta({
              kind: "text_delta",
              messageId,
              delta: remaining,
            });
          }
          emitDelta({
            kind: "turn_finish",
            messageId,
            status: "complete",
          });
        } else {
          emitDelta({
            kind: "turn_error",
            messageId,
            status: projected.status,
            message: projected.text,
          });
        }

        lastTerminalAssistantEntryId = projected.entryId;
        activeGeneration = undefined;
      }

      const generation = projectLiveGeneration(live);
      if (generation !== undefined) {
        if (
          activeGeneration !== undefined &&
          (activeGeneration.taskId !== generation.taskId ||
            activeGeneration.attempt !== generation.attempt)
        ) {
          emitDelta({
            kind: "turn_error",
            messageId: activeGeneration.messageId,
            status: "interrupted",
            message: "Response interrupted.",
          });
          activeGeneration = undefined;
        }
        if (activeGeneration === undefined) {
          activeGeneration = {
            taskId: generation.taskId,
            attempt: generation.attempt,
            messageId: generation.messageId,
            emittedText: generation.text,
          };
          emitDelta({
            kind: "turn_start",
            messageId: generation.messageId,
            role: "agent",
            createdAt: generation.createdAt,
          });
          emitDelta({
            kind: "text_delta",
            messageId: generation.messageId,
            delta: generation.text,
          });
        } else if (
          generation.text.length > activeGeneration.emittedText.length &&
          generation.text.startsWith(activeGeneration.emittedText)
        ) {
          const delta = generation.text.slice(activeGeneration.emittedText.length);
          activeGeneration.emittedText = generation.text;
          emitDelta({
            kind: "text_delta",
            messageId: activeGeneration.messageId,
            delta,
          });
        }
      }

      if (live?.runFailure !== undefined) {
        const failure = projectRunFailure(live, lastTerminalAssistantEntryId, modelsInitError);
        if (failure !== undefined && lastEmittedFailureTaskId !== failure.taskId) {
          if (activeGeneration !== undefined) {
            emitDelta({
              kind: "turn_error",
              messageId: activeGeneration.messageId,
              status: failure.status,
              message: failure.message,
            });
            activeGeneration = undefined;
          } else {
            emitDelta({
              kind: "turn_start",
              messageId: failure.messageId,
              role: "agent",
              createdAt: lastCreatedAt ?? new Date().toISOString(),
            });
            emitDelta({
              kind: "turn_error",
              messageId: failure.messageId,
              status: failure.status,
              message: failure.message,
            });
          }
          lastEmittedFailureTaskId = failure.taskId;
        }
      } else {
        lastEmittedFailureTaskId = undefined;
      }

      if (live?.run === undefined && activeGeneration !== undefined) {
        emitDelta({
          kind: "turn_error",
          messageId: activeGeneration.messageId,
          status: "interrupted",
          message: "Response interrupted.",
        });
        activeGeneration = undefined;
      }

      // After the Owner entries above, so a message the run picked up is never missing from the Thread.
      const queued = projectQueued(inbox);
      if (!sameQueued(queued, cachedQueued)) {
        cachedQueued = queued;
        emitDelta({ kind: "queued", messages: queued });
      }

      // Last, so the status line clears only after the turn's final deltas.
      const activity = activityOf(live);
      if (JSON.stringify(activity) !== JSON.stringify(cachedActivity)) {
        cachedActivity = activity;
        emitDelta({ kind: "activity", ...(activity !== undefined ? { activity } : {}) });
      }
    }

    watch.start((call) => {
      if (call.kind === "value") {
        processViewChange(
          call.value.entries,
          call.value.before,
          call.value.docs["pi.live"],
          call.value.docs["pi.inbox"] as InboxState | undefined,
        );
      }
      return Promise.resolve();
    });

    function uncertainCallsIn(id: string): { uncertainCalls?: UncertainCall[] } {
      if (options.approvals === undefined) return {};
      const calls = options.approvals.store
        .uncertainCalls(options.approvals.profileId)
        .filter((call) => call.threadId === id && call.agentId === agentId)
        .map(({ tool, toolLabel, since }) => ({ tool, toolLabel, since }));
      return calls.length > 0 ? { uncertainCalls: calls } : {};
    }

    function snapshot(): ThreadSnapshot {
      const activity = activityOf(cachedLive);
      const interruptions = cachedEntries.flatMap((entry) => {
        const projected = projectEntry(entry);
        return projected?.kind === "interruption" ? [toInterruption(projected.interruption)] : [];
      });
      return {
        id: threadId,
        agentName: agentDef.name,
        status: deriveThreadStatus(cachedLive),
        messages: mapEntriesToMessages(cachedEntries, cachedLive, modelsInitError),
        ...(options.followUps !== undefined
          ? {
              followUps: options.followUps.store
                .pending(options.followUps.profileId, threadId)
                .map(publicFollowUp),
            }
          : {}),
        ...(options.approvals !== undefined
          ? {
              approvals: options.approvals.store.waiting(options.approvals.profileId),
            }
          : {}),
        ...uncertainCallsIn(threadId),
        ...(cachedQueued.length > 0 ? { queued: cachedQueued } : {}),
        ...(activity !== undefined ? { activity } : {}),
        ...(interruptions.length > 0 ? { interruptions } : {}),
      };
    }

    return {
      threadId,
      conversation,
      snapshot,
      subscribe(listener) {
        const current = snapshot();
        const currentSeq = seq;
        listeners.add(listener);
        return {
          snapshot: current,
          seq: currentSeq,
          unsubscribe: () => {
            listeners.delete(listener);
          },
        };
      },
      emit: emitDelta,
      async stop() {
        await watch.stop();
        listeners.clear();
      },
    };
  }

  const mainView = await openThreadView(conversation, mainThreadId);
  const views = new Map<string, Promise<ThreadView>>([[mainThreadId, Promise.resolve(mainView)]]);
  const delegatedPrefix = delegatedThreadId(agentId, "");

  /**
   * The view of a Thread beside the main one (a delegated Thread, or a Trigger's Thread): its
   * conversation is created on first use and recorded with the Thread id in the same commit, so the
   * Thread and its context outlive restarts. `DelegatedThreads` keeps every such Thread.
   */
  function delegatedView(threadId: string): Promise<ThreadView> {
    const existing = views.get(threadId);
    if (existing !== undefined) return existing;
    const opening = (async () => {
      const recorded = (await harness.snapshot(DelegatedThreads, BACKGROUND_CONTEXT))?.threads[
        threadId
      ];
      let delegated =
        recorded === undefined
          ? undefined
          : await harness.conversation(recorded as ConversationId, BACKGROUND_CONTEXT);
      if (delegated === undefined) {
        delegated = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            init: async (tx, id) => {
              (await tx.doc(DelegatedThreads)).threads[threadId] = id;
            },
          },
          BACKGROUND_CONTEXT,
        );
      }
      await delegated.configure(
        isTriggerThread(threadId) ? triggerRunAgentChange : chatAgentChange,
        BACKGROUND_CONTEXT,
      );
      return openThreadView(delegated, threadId);
    })();
    views.set(threadId, opening);
    void opening.catch(() => views.delete(threadId));
    return opening;
  }

  function viewFor(threadId: string, requestId?: string): Promise<ThreadView> {
    if (threadId === mainThreadId) return Promise.resolve(mainView);
    if (agentId !== MAIN_AGENT_ID && threadId.startsWith(delegatedPrefix)) {
      return delegatedView(threadId);
    }
    if (isTriggerThread(threadId)) return delegatedView(threadId);
    return Promise.reject(
      new AgentRuntimeError("unknown_thread", `Unknown thread "${threadId}".`, {
        threadId,
        ...(requestId !== undefined ? { requestId } : {}),
      }),
    );
  }

  // Delegated and Trigger Threads resume with the Agent, so their work counts for `waitForIdle`.
  {
    const recorded = await harness.snapshot(DelegatedThreads, BACKGROUND_CONTEXT);
    for (const threadId of Object.keys(recorded?.threads ?? {})) await delegatedView(threadId);
  }

  const unsubscribeFollowUps = options.followUps?.store.onChange((change) => {
    const followUps = options.followUps;
    if (followUps === undefined || change.profileId !== followUps.profileId) return;
    const pendingView = views.get(change.threadId);
    if (pendingView === undefined) return;
    const items = followUps.store.pending(followUps.profileId, change.threadId).map(publicFollowUp);
    void pendingView.then((view) => {
      view.emit({ kind: "follow_ups", followUps: items });
    });
  });

  // Every device of this Profile sees each Approval change, from any Thread or Module, live.
  const unsubscribeApprovals = options.approvals?.store.subscribe(
    options.approvals.profileId,
    (approval) => {
      for (const pending of views.values()) {
        void pending.then((view) => {
          view.emit({ kind: "approval", approval });
        });
      }
    },
  );

  /** What a settled delegated question produced: the final answer and the Tool results before it. */
  async function answerOf(
    delegated: Conversation,
    record: SubmissionRecord,
  ): Promise<DelegatedAnswer> {
    if (record.status !== "done" || record.type !== "input") {
      const detail =
        record.status === "unanswered" && record.detail !== undefined
          ? `: ${typeof record.detail === "string" ? record.detail : JSON.stringify(record.detail)}`
          : "";
      const reason = record.status === "unanswered" ? record.reason : record.status;
      return {
        status: "failed",
        reason: sanitizeErrorMessage(`${reason}${detail}`, "The Subagent failed."),
      };
    }
    const toolResults: DelegatedToolResult[] = [];
    let answer = "";
    let cursor: Cursor | undefined;
    do {
      const page = await delegated.entries(
        { order: "ascending", minEntryId: record.entry, maxEntryId: record.answer },
        ENTRY_SCAN_PAGE_SIZE,
        cursor,
        BACKGROUND_CONTEXT,
      );
      for (const entry of page.items) {
        const message = entry.model?.[0];
        if (ToolResultEntry.is(entry) && message?.role === "toolResult") {
          const text = message.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("");
          toolResults.push({
            tool: message.toolName,
            text,
            isError: message.isError,
            refused: message.isError && isApprovalRefusal(text),
          });
        } else if (entry.id === record.answer) {
          const projected = projectEntry(entry);
          if (projected?.kind === "agent") answer = projected.text;
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return { status: "answered", answer, toolResults };
  }

  /**
   * Where the Profile stopped listening to the Agent's last spoken reply, unless they have said
   * something since: the latest interruption entry after the latest Owner entry.
   */
  async function unheardReply(): Promise<InterruptionRecord | undefined> {
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries({}, ENTRY_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT);
      for (const entry of page.items) {
        if (entry.kind === ALFRED_INTERRUPTION_ENTRY_KIND) return interruptionOf(entry.data);
        if (entry.kind === ALFRED_OWNER_ENTRY_KIND || UserEntry.is(entry)) return undefined;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  }

  /** Trigger cards posted to the Main Agent Thread since the Profile's last message, oldest first. */
  async function unseenTriggerCards(): Promise<TriggerResultCard[]> {
    const cards: TriggerResultCard[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await conversation.entries({}, ENTRY_SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT);
      for (const entry of page.items) {
        if (entry.kind === ALFRED_OWNER_ENTRY_KIND || UserEntry.is(entry)) {
          return cards.reverse();
        }
        if (entry.kind === ALFRED_TRIGGER_CARD_ENTRY_KIND) {
          const card = triggerCardOf(entry.data);
          if (card !== undefined) cards.push(card);
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return cards.reverse();
  }

  /** The Approvals still pending for calls this Agent made in `threadId`, whose work was stopped. */
  function cancelApprovals(threadId: string): void {
    if (options.approvals === undefined) return;
    options.approvals.store.cancelPending({
      profileId: options.approvals.profileId,
      agentId,
      threadId,
    });
  }

  harness.resume();

  // A restart runs no Tool code for a parked `delegate` call, so its wait for the Subagent's answer
  // is rejoined here, from what the call published. The request id finds the question it asked.
  if (delegation !== undefined) {
    const live = await harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
    for (const slot of live?.tools ?? []) {
      const details = delegateCallDetails(slot.details);
      if (
        slot.name !== DELEGATE_TOOL_NAME ||
        slot.status !== "sleeping" ||
        slot.taskId === undefined ||
        details === undefined
      ) {
        continue;
      }
      const taskId = Number(slot.taskId);
      const target = delegation.subagents.find((agent) => agent.id === details.agentId);
      void delegation
        .ask({
          agentId: details.agentId,
          requestId: delegateRequestId(slot.taskId, slot.callId),
          fromThreadId: mainThreadId,
          taskId,
        })
        .catch(async (error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          const name = target?.name ?? details.agentId;
          await harness
            .signal(
              taskId as TaskId,
              DelegationSettled,
              "answer",
              { text: `${name} could not answer: ${reason}`, isError: true },
              BACKGROUND_CONTEXT,
            )
            .catch(() => undefined);
        });
    }
  }

  async function admitMainThreadInput(options: {
    threadId: string;
    requestId: string;
    readOnlyMessage: string;
    promptText: string;
    /** A note only the Agent gets, after the daemon's own context notes. */
    agentNote?: string;
    entryKind: string;
    entryData: (hasContextNote: boolean) => Exclude<EntryRecord["data"], undefined>;
    attachments?: SubmitInput["attachments"];
  }): Promise<SubmitResult> {
    if (options.threadId !== mainThreadId) {
      await viewFor(options.threadId, options.requestId);
      throw new AgentRuntimeError("invalid_state", options.readOnlyMessage, {
        threadId: options.threadId,
        requestId: options.requestId,
      });
    }

    await ensureModelsLoaded();
    const attachments = options.attachments;
    if (attachments?.hasImages === true && !modelSeesImages()) {
      throw new AgentRuntimeError("attachment_refused", MODEL_CANNOT_SEE_IMAGES, {
        threadId: options.threadId,
        requestId: options.requestId,
      });
    }

    const interrupted = await unheardReply();
    const triggerCards = agentId === MAIN_AGENT_ID ? await unseenTriggerCards() : [];
    const contextNotes = [
      ...(interrupted === undefined ? [] : [interruptionNote(interrupted)]),
      ...(triggerCards.length === 0 ? [] : [triggerCardsNote(triggerCards)]),
      ...(options.agentNote === undefined ? [] : [options.agentNote]),
    ];
    const note = contextNotes.length === 0 ? undefined : contextNotes.join("\n\n");
    const said = note === undefined ? options.promptText : `${note}\n\n${options.promptText}`;
    const admission = await conversation.commit(async (tx) => {
      const existing = await tx.submissionByRequest(conversation.id, options.requestId);
      if (existing !== undefined) {
        if (existing.type !== "input") {
          throw new AgentRuntimeError(
            "invalid_state",
            `Request "${options.requestId}" already identifies a non-input submission.`,
            { threadId: options.threadId, requestId: options.requestId },
          );
        }
        return { submissionId: existing.id, deduplicated: true };
      }

      const submissionId = await conversation.admit(tx, {
        type: "input",
        content:
          attachments === undefined
            ? said
            : [
                ...(said.trim().length > 0 ? [{ type: "text" as const, text: said }] : []),
                ...attachments.content,
              ],
        requestId: options.requestId,
        entry: {
          kind: options.entryKind,
          data: options.entryData(note !== undefined),
        },
      });
      return { submissionId, deduplicated: false };
    }, BACKGROUND_CONTEXT);

    return {
      threadId: options.threadId,
      requestId: options.requestId,
      submissionId: String(admission.submissionId),
      deduplicated: admission.deduplicated,
    };
  }

  let closePromise: Promise<void> | undefined;

  return {
    async getSnapshot(threadId = mainThreadId): Promise<ThreadSnapshot> {
      return (await viewFor(threadId)).snapshot();
    },

    async subscribeThread(
      threadId: string,
      listener: (delta: ThreadDeltaEvent) => void,
    ): Promise<ThreadSubscription> {
      return (await viewFor(threadId)).subscribe(listener);
    },

    async submit(input: SubmitInput): Promise<SubmitResult> {
      return admitMainThreadInput({
        threadId: input.threadId,
        requestId: input.requestId,
        readOnlyMessage:
          "This Thread is read-only: it shows the questions the Main Agent delegated.",
        promptText: input.text,
        ...(input.spoken === true || input.contextNote !== undefined
          ? {
              agentNote: [
                input.spoken === true ? SPOKEN_REQUEST_NOTE : undefined,
                input.contextNote,
              ]
                .filter((note) => note !== undefined)
                .join("\n\n"),
            }
          : {}),
        entryKind: ALFRED_OWNER_ENTRY_KIND,
        // The Thread shows what the Owner said and sent; the note is only for the Agent.
        entryData: (hasNote) =>
          input.attachments !== undefined
            ? {
                requestId: input.requestId,
                text: input.text,
                attachments: input.attachments.refs,
              }
            : hasNote
              ? { requestId: input.requestId, text: input.text }
              : { requestId: input.requestId },
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      });
    },

    async submitSurfaceAction(input: SurfaceActionInput): Promise<SubmitResult> {
      let declaredWrite: DeclaredSurfaceWrite | undefined;
      if (input.threadId === mainThreadId) {
        const latestSurface = latestSurfaceOf(await readAllEntries(conversation), input.surfaceId);
        const button = latestSurface?.components.find(
          (comp) => comp.component === "Button" && comp.action.name === input.actionName,
        );
        if (
          button?.component === "Button" &&
          button.action.kind === "write" &&
          button.action.tool !== undefined &&
          button.action.summary !== undefined
        ) {
          const catalogRisk = options.approvals?.store.catalog.gated(button.action.tool)?.risk;
          if (catalogRisk === "write") {
            declaredWrite = {
              tool: button.action.tool,
              summary: button.action.summary,
              ...(button.action.target !== undefined ? { target: button.action.target } : {}),
            };
          }
        }
      }
      const consentNote =
        declaredWrite === undefined
          ? ""
          : ` (pre-consented write for tool "${declaredWrite.tool}": ${declaredWrite.summary})`;
      const actionPrompt = `[Surface action "${input.actionName}" on "${input.surfaceId}"${consentNote} with dataModel: ${JSON.stringify(input.dataModel)}]`;
      return admitMainThreadInput({
        threadId: input.threadId,
        requestId: input.requestId,
        readOnlyMessage:
          "This Thread is read-only: Surface actions require the Agent's main Thread.",
        promptText: actionPrompt,
        entryKind: ALFRED_SURFACE_ACTION_ENTRY_KIND,
        entryData: () => ({
          requestId: input.requestId,
          surfaceAction: {
            surfaceId: input.surfaceId,
            actionName: input.actionName,
            dataModel: input.dataModel,
          },
          ...(declaredWrite !== undefined ? { declaredWrite } : {}),
        }),
      });
    },

    async spokenRendition(threadId: string, requestId: string): Promise<unknown> {
      if (threadId !== mainThreadId) return undefined;
      let rendition: unknown;
      let inRequest = false;
      for (const entry of await readAllEntries(conversation)) {
        if (entry.kind === ALFRED_OWNER_ENTRY_KIND || UserEntry.is(entry)) {
          if (inRequest) break;
          inRequest = extractRequestId(entry.data) === requestId;
          continue;
        }
        if (!inRequest || !ToolResultEntry.is(entry)) continue;
        const result = entry.model?.[0];
        if (result?.role !== "toolResult" || result.isError) continue;
        if (result.toolName !== VOICE_SUMMARY_TOOL_NAME) continue;
        rendition = voiceSummaryDetailsOf(result.details);
      }
      return rendition;
    },

    async recordInterruption(input: RecordInterruptionInput): Promise<{ deduplicated: boolean }> {
      if (input.threadId !== mainThreadId) {
        await viewFor(input.threadId);
        throw new AgentRuntimeError(
          "invalid_state",
          "Only the Main Agent Thread has spoken replies.",
          { threadId: input.threadId, requestId: input.interruption.requestId },
        );
      }
      const requestId = `interrupt:${input.interruption.requestId}`;
      return conversation.commit(async (tx) => {
        const existing = await tx.submissionByRequest(conversation.id, requestId);
        if (existing !== undefined) return { deduplicated: true };
        await conversation.admit(tx, {
          type: "write",
          requestId,
          entry: {
            kind: ALFRED_INTERRUPTION_ENTRY_KIND,
            data: {
              requestId: input.interruption.requestId,
              afterSentence: input.interruption.afterSentence,
              offset: input.interruption.offset,
              ...(input.sentence === undefined ? {} : { sentence: input.sentence }),
            },
          },
        });
        return { deduplicated: false };
      }, BACKGROUND_CONTEXT);
    },

    async recordSpokenExchange(
      input: RecordSpokenExchangeInput,
    ): Promise<RecordSpokenExchangeResult> {
      if (input.threadId !== mainThreadId) {
        await viewFor(input.threadId);
        throw new AgentRuntimeError(
          "invalid_state",
          "Only interactive Agent Threads record spoken exchanges.",
          { threadId: input.threadId, requestId: input.requestId },
        );
      }
      const key = `spoken:${input.requestId}`;
      const admitWrite = async (
        requestId: string,
        buildEntry: () => {
          kind: string;
          data?: Exclude<EntryRecord["data"], undefined>;
          model?: Exclude<EntryRecord["model"], undefined>;
        },
      ): Promise<boolean> => {
        return conversation.commit(async (tx) => {
          const existing = await tx.submissionByRequest(conversation.id, requestId);
          if (existing !== undefined) return true;
          await conversation.admit(tx, {
            type: "write",
            requestId,
            entry: buildEntry(),
          });
          return false;
        }, BACKGROUND_CONTEXT);
      };

      const timestamp = Date.now();
      let deduplicated = true;
      if (input.ownerText !== undefined && input.ownerText.trim().length > 0) {
        const text = input.ownerText.trim();
        const wasDup = await admitWrite(`${key}:owner`, () => ({
          kind: ALFRED_OWNER_ENTRY_KIND,
          data: { requestId: input.requestId, text },
          model: [{ role: "user", content: text, timestamp }],
        }));
        if (!wasDup) deduplicated = false;
      }
      if (input.agentText !== undefined) {
        const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
        const agentText = input.agentText;
        const wasDup = await admitWrite(`${key}:agent`, () => ({
          kind: AssistantEntry.kind,
          data: {
            requestId: input.requestId,
            ...(input.partial ? { partial: true } : {}),
            ...(input.uncertain ? { uncertain: true } : {}),
          },
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: agentText }],
              api: "alfred-voice",
              provider: "alfred-voice",
              model: "local-voice",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: zeroCost,
              },
              stopReason: input.partial ? "aborted" : "stop",
              timestamp,
            },
          ],
        }));
        if (!wasDup) deduplicated = false;
      }
      if (input.interruption !== undefined) {
        const interruption = input.interruption;
        const wasDup = await admitWrite(`interrupt:${input.requestId}`, () => ({
          kind: ALFRED_INTERRUPTION_ENTRY_KIND,
          data: {
            requestId: input.requestId,
            afterSentence: interruption.afterSentence,
            offset: interruption.offset,
            ...(interruption.sentence === undefined ? {} : { sentence: interruption.sentence }),
            ...(input.partial ? { partial: true } : {}),
            ...(input.uncertain ? { uncertain: true } : {}),
          },
        }));
        if (!wasDup) deduplicated = false;
      }
      return { requestId: input.requestId, deduplicated };
    },

    async delegate(request: DelegatedQuestion): Promise<{ settled: Promise<DelegatedAnswer> }> {
      if (agentId === MAIN_AGENT_ID || !request.threadId.startsWith(delegatedPrefix)) {
        throw new AgentRuntimeError(
          "unknown_thread",
          `Unknown delegated thread "${request.threadId}".`,
          { threadId: request.threadId, requestId: request.requestId },
        );
      }
      await ensureModelsLoaded();
      const delegated = (await delegatedView(request.threadId)).conversation;
      // The request id makes the question idempotent: asking again finds the same submission.
      const question = request.question;
      const submissionId = await delegated.commit(async (tx) => {
        const existing = await tx.submissionByRequest(delegated.id, request.requestId);
        if (existing !== undefined) return existing.id;
        if (question === undefined) {
          throw new AgentRuntimeError("runtime_error", "The delegated question was lost.", {
            threadId: request.threadId,
            requestId: request.requestId,
          });
        }
        const carried = request.attachments;
        if (carried?.hasImages === true && !modelSeesImages()) {
          throw new AgentRuntimeError("attachment_refused", MODEL_CANNOT_SEE_IMAGES, {
            threadId: request.threadId,
            requestId: request.requestId,
          });
        }
        return delegated.admit(tx, {
          type: "input",
          content:
            carried === undefined
              ? question
              : [{ type: "text" as const, text: question }, ...carried.content],
          requestId: request.requestId,
          entry: {
            kind: ALFRED_DELEGATION_ENTRY_KIND,
            data:
              carried === undefined
                ? { requestId: request.requestId }
                : { requestId: request.requestId, text: question, attachments: carried.refs },
          },
        });
      }, BACKGROUND_CONTEXT);
      const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
      if (submission === undefined) {
        throw new AgentRuntimeError("runtime_error", "The delegated question was lost.", {
          threadId: request.threadId,
          requestId: request.requestId,
        });
      }
      return {
        settled: submission.wait(BACKGROUND_CONTEXT).then((record) => answerOf(delegated, record)),
      };
    },

    async runTrigger(input: TriggerRunInput): Promise<{ settled: Promise<TriggerRunOutcome> }> {
      if (!isTriggerThread(input.threadId)) {
        throw new AgentRuntimeError(
          "unknown_thread",
          `Unknown Trigger thread "${input.threadId}".`,
          {
            threadId: input.threadId,
            requestId: input.requestId,
          },
        );
      }
      await ensureModelsLoaded();
      enterUnattended(input.threadId);
      let settled: Promise<TriggerRunOutcome>;
      try {
        const thread = (await delegatedView(input.threadId)).conversation;
        const run = input.run;
        // The run id makes the run idempotent: admitting it again finds the same submission.
        const submissionId = await thread.commit(async (tx) => {
          const existing = await tx.submissionByRequest(thread.id, input.requestId);
          if (existing !== undefined) return existing.id;
          if (run === undefined) {
            throw new AgentRuntimeError("runtime_error", "The Trigger run was lost.", {
              threadId: input.threadId,
              requestId: input.requestId,
            });
          }
          return thread.admit(tx, {
            type: "input",
            content: triggerRunPrompt(run.card, run.instructions),
            requestId: input.requestId,
            entry: {
              kind: ALFRED_TRIGGER_RUN_ENTRY_KIND,
              data: { requestId: input.requestId, text: run.instructions, triggerRun: run.card },
            },
          });
        }, BACKGROUND_CONTEXT);
        const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
        if (submission === undefined) {
          throw new AgentRuntimeError("runtime_error", "The Trigger run was lost.", {
            threadId: input.threadId,
            requestId: input.requestId,
          });
        }
        settled = submission
          .wait(BACKGROUND_CONTEXT)
          .then(async (record): Promise<TriggerRunOutcome> => {
            const answer = await answerOf(thread, record);
            return answer.status === "failed"
              ? { ok: false, reason: answer.reason }
              : { ok: true, reply: answer.answer };
          })
          .finally(() => {
            leaveUnattended(input.threadId);
          });
      } catch (error) {
        leaveUnattended(input.threadId);
        throw error;
      }
      return { settled };
    },

    async postTriggerCard(input: { requestId: string; card: TriggerResultCard }): Promise<void> {
      if (agentId !== MAIN_AGENT_ID) return;
      const requestId = `trigger-card:${input.requestId}`;
      await conversation.commit(async (tx) => {
        const existing = await tx.submissionByRequest(conversation.id, requestId);
        if (existing !== undefined) return;
        await conversation.admit(tx, {
          type: "write",
          requestId,
          entry: {
            kind: ALFRED_TRIGGER_CARD_ENTRY_KIND,
            data: { requestId: input.requestId, triggerCard: input.card },
          },
        });
      }, BACKGROUND_CONTEXT);
    },

    async postTriggerNote(input: {
      threadId: string;
      requestId: string;
      card: TriggerNoteCard;
    }): Promise<void> {
      if (!isTriggerThread(input.threadId)) return;
      const thread = (await delegatedView(input.threadId)).conversation;
      const requestId = `trigger-note:${input.requestId}`;
      await thread.commit(async (tx) => {
        const existing = await tx.submissionByRequest(thread.id, requestId);
        if (existing !== undefined) return;
        await thread.admit(tx, {
          type: "write",
          requestId,
          entry: {
            kind: ALFRED_TRIGGER_NOTE_ENTRY_KIND,
            data: { requestId: input.requestId, triggerNote: input.card },
          },
        });
      }, BACKGROUND_CONTEXT);
    },

    async runFollowUp(input: FollowUpRunInput): Promise<{ settled: Promise<TriggerRunOutcome> }> {
      await ensureModelsLoaded();
      enterUnattended(input.threadId);
      let settled: Promise<TriggerRunOutcome>;
      try {
        const thread =
          input.threadId === mainThreadId
            ? conversation
            : (await delegatedView(input.threadId)).conversation;
        const note = input.note;
        const submissionId = await thread.commit(async (tx) => {
          const existing = await tx.submissionByRequest(thread.id, input.requestId);
          if (existing !== undefined) return existing.id;
          if (note === undefined) {
            throw new AgentRuntimeError("runtime_error", "The Follow-up note was lost.", {
              threadId: input.threadId,
              requestId: input.requestId,
            });
          }
          return thread.admit(tx, {
            type: "input",
            content: `[Follow-up]\n${note}`,
            requestId: input.requestId,
            entry: {
              kind: ALFRED_OWNER_ENTRY_KIND,
              data: { requestId: input.requestId, text: note },
            },
          });
        }, BACKGROUND_CONTEXT);
        const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
        if (submission === undefined) {
          throw new AgentRuntimeError("runtime_error", "The Follow-up was lost.", {
            threadId: input.threadId,
            requestId: input.requestId,
          });
        }
        settled = submission
          .wait(BACKGROUND_CONTEXT)
          .then(async (record): Promise<TriggerRunOutcome> => {
            const answer = await answerOf(thread, record);
            return answer.status === "failed"
              ? { ok: false, reason: answer.reason }
              : { ok: true, reply: answer.answer };
          })
          .finally(() => {
            leaveUnattended(input.threadId);
          });
      } catch (error) {
        leaveUnattended(input.threadId);
        throw error;
      }
      return { settled };
    },

    async cancelDelegation(request: Omit<DelegatedQuestion, "question">): Promise<void> {
      if (agentId === MAIN_AGENT_ID || !request.threadId.startsWith(delegatedPrefix)) return;
      const delegated = (await delegatedView(request.threadId)).conversation;
      const submissionId = await delegated.commit(
        async (tx) => (await tx.submissionByRequest(delegated.id, request.requestId))?.id,
        BACKGROUND_CONTEXT,
      );
      if (submissionId === undefined) return;
      // A queued question is withdrawn. One being answered is the delegated Thread's current run:
      // stopping it aborts its parked calls, whose Approvals nobody needs to answer any more.
      const aborted = await harness.abortSubmission(submissionId, BACKGROUND_CONTEXT, delegated.id);
      if (aborted !== "already_placed") return;
      await delegated.abort(BACKGROUND_CONTEXT);
      cancelApprovals(request.threadId);
    },

    async stop(threadId: string): Promise<void> {
      if (threadId !== mainThreadId) {
        await viewFor(threadId);
        throw new AgentRuntimeError(
          "invalid_state",
          "This Thread is read-only: only its Main Agent Thread can stop it.",
          { threadId },
        );
      }
      // Aborting the turn also aborts its parked `delegate` calls, whose `cancel` stops the Subagents.
      await conversation.abort(BACKGROUND_CONTEXT);
      cancelApprovals(mainThreadId);
    },

    async cancelRequest(threadId: string, requestId: string): Promise<RequestCancellation> {
      if (threadId !== mainThreadId) {
        await viewFor(threadId);
        throw new AgentRuntimeError(
          "invalid_state",
          "This Thread is read-only: only its Main Agent Thread can cancel its work.",
          { threadId, requestId },
        );
      }
      const submissionId = await conversation.commit(
        async (tx) => (await tx.submissionByRequest(conversation.id, requestId))?.id,
        BACKGROUND_CONTEXT,
      );
      if (submissionId === undefined) return "not_found";
      const aborted = await harness.abortSubmission(
        submissionId,
        BACKGROUND_CONTEXT,
        conversation.id,
      );
      if (aborted === "aborted") return "withdrawn";
      if (aborted !== "already_placed") return aborted;
      // In the conversation already: stop it only while its run is the Agent's current one, so a
      // later request's run is never cut short for an earlier one that is finished.
      const current = mainView.snapshot();
      const latestOwner = current.messages.findLast((message) => message.role === "owner");
      const working =
        current.status === "streaming" ||
        (current.approvals?.some((approval) => approval.status === "pending") ?? false);
      if (!working || latestOwner?.requestId !== requestId) return "settled";
      await conversation.abort(BACKGROUND_CONTEXT);
      cancelApprovals(mainThreadId);
      return "stopped";
    },

    async settleDelegation(taskId: number, outcome: DelegationOutcome): Promise<void> {
      // `duplicate`, `closed` or `not_found` mean the call already has its outcome or is gone.
      await harness.signal(
        taskId as TaskId,
        DelegationSettled,
        "answer",
        outcome,
        BACKGROUND_CONTEXT,
      );
    },

    async waitForIdle(): Promise<void> {
      let settled = false;
      await new Promise<void>((resolve) => {
        const check = () => {
          void Promise.all(views.values()).then((open) => {
            const snapshots = open.map((view) => view.snapshot());
            const approvalsWaiting =
              snapshots[0]?.approvals?.some((approval) => approval.status === "pending") ?? false;
            if (
              !settled &&
              !approvalsWaiting &&
              snapshots.every(
                (snapshot) => snapshot.status === "idle" && (snapshot.queued?.length ?? 0) === 0,
              )
            ) {
              settled = true;
              changeListeners.delete(check);
              resolve();
            }
          });
        };
        changeListeners.add(check);
        check();
      });
    },

    async wakeApproval(taskId: number, approvalId: string): Promise<void> {
      // `closed` or `not_found` means nothing is parked any more; the recorded outcome still stands.
      await harness.signal(taskId as TaskId, ApprovalAnswered, approvalId, {}, BACKGROUND_CONTEXT);
    },

    close(): Promise<void> {
      closePromise ??= (async () => {
        unsubscribeApprovals?.();
        unsubscribeFollowUps?.();
        stopConnectorChanges?.();
        changeListeners.clear();
        for (const pending of views.values()) {
          const view = await pending.catch(() => undefined);
          await view?.stop();
        }
        await harness.close(BACKGROUND_CONTEXT);
      })();
      return closePromise;
    },
  };
}
