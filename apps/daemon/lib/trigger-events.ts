import type {
  TriggerEventCatalog,
  TriggerEventItem,
  TriggerEventSource,
  TriggerEventSourceView,
} from "@alfred/protocol";
import {
  NAMED_EVENTS,
  type NamedEvent,
  type NamedEvents,
  type PolledItem,
} from "./named-events.ts";
import type { ConnectorAccess, ConnectorClock, RemoteConnectors } from "./remote-connectors.ts";
import type { StoredTrigger, TriggerStore } from "./triggers.ts";

/** How an event reached Alfred. */
export type EventSourceKind = "poll" | "webhook" | "stream";

/** What a source hands the pipeline: one event of one Trigger, with every item it brought. */
export interface TriggerEventBatch {
  triggerId: string;
  /** The event's name as the Profile knows it, such as "Event starts in 15 minutes". */
  eventName: string;
  items: TriggerEventItem[];
  sourceKind: EventSourceKind;
}

/** Where a source sends its events: the single path from "event with items" to a run. */
export interface EventSink {
  /** The Triggers that wait for a Connector event and may still run. */
  eventTriggers(): StoredTrigger[];
  /**
   * Make one run of the Trigger with all the batch's items. Resolves to whether a run started:
   * `false` when the Trigger is gone or Alfred is preparing a host update.
   */
  emit(batch: TriggerEventBatch): Promise<boolean>;
}

/**
 * Something that brings events. A poll source asks Connectors on an interval; a webhook source
 * (a later addition) answers calls to a Trigger's URL; a stream source holds a connection open
 * and pushes what it hears (Slack Socket Mode, IMAP IDLE). All of them end in `sink.emit`.
 */
export interface EventSource {
  readonly kind: EventSourceKind;
  start(sink: EventSink): void;
  stop(): void;
}

/** The longest single wait before the poller looks at its due times again. */
const MAX_WAIT_MS = 60 * 60 * 1000;
const MINUTE = 60_000;

function shownItem(item: PolledItem): TriggerEventItem {
  return {
    id: item.id,
    title: item.title,
    at: new Date(item.at).toISOString(),
    ...(item.detail === undefined ? {} : { detail: item.detail }),
  };
}

function rowFor(
  namedEvents: NamedEvents,
  serverName: string | undefined,
  key: string,
): NamedEvent | undefined {
  return serverName === undefined
    ? undefined
    : namedEvents[serverName]?.find((row) => row.key === key);
}

export interface PollSourceOptions {
  store: TriggerStore;
  connectors: Pick<RemoteConnectors, "eventConnectorsFor" | "readTool">;
  /** What the Trigger's Agent may use; `undefined` when its Agent or Profile is gone. */
  accessFor(trigger: StoredTrigger): ConnectorAccess | undefined;
  clock: ConnectorClock;
  namedEvents?: NamedEvents;
  onError(error: unknown): void;
}

/**
 * The poll source: every `intervalMinutes` it calls the Connector's read Tool for each event
 * Trigger, and sends the items that are new since the last look as one batch. A Connector that is
 * not connected is skipped, so an outage makes no failed runs.
 */
export function createPollSource(options: PollSourceOptions) {
  const { store, clock, connectors } = options;
  const namedEvents = options.namedEvents ?? NAMED_EVENTS;
  /** When each Trigger is polled next; a Trigger not listed is polled as soon as possible. */
  const nextPoll = new Map<string, number>();
  let sink: EventSink | undefined;
  let timer: unknown;
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let working = false;
  /** Polls run one after the other, each at the time it came due. */
  let queue: Promise<void> = Promise.resolve();

  /**
   * Look at the Connector once. A Trigger that has not recorded what already exists records it
   * (without running); otherwise the new items make one run.
   */
  async function check(triggerId: string, profileId: string, now: number): Promise<void> {
    const trigger = store.get(profileId, triggerId);
    if (trigger === undefined || trigger.deleted || trigger.event === undefined) return;
    const { event } = trigger;
    const access = options.accessFor(trigger);
    if (access === undefined) return;
    const connector = connectors.eventConnectorsFor(access).find((c) => c.id === event.connectorId);
    if (connector === undefined || !connector.connected) return;
    const recipe = rowFor(namedEvents, connector.serverName, event.key)?.poll;
    if (recipe === undefined) return;
    let answer: string;
    try {
      answer = await connectors.readTool(
        access,
        connector.id,
        recipe.tool,
        recipe.arguments({
          now,
          minutes: event.minutes,
          parameter: event.parameter,
          intervalMs: event.intervalMinutes * MINUTE,
        }),
      );
    } catch {
      // The Connector marks itself down when its server fails; the next poll sees that.
      return;
    }
    const ready = recipe
      .parse(answer, event.parameter)
      .filter((item) => recipe.fires(item, now, event.minutes));
    if (!trigger.baselined) {
      store.markSeen(
        trigger.id,
        ready.map((item) => item.id),
      );
      store.markBaselined(trigger.id);
      return;
    }
    const seen = store.seenItems(trigger.id);
    const fresh = ready.filter((item) => !seen.has(item.id));
    if (fresh.length === 0 || sink === undefined) return;
    const started = await sink.emit({
      triggerId: trigger.id,
      eventName: event.label,
      items: fresh.map(shownItem),
      sourceKind: "poll",
    });
    if (started)
      store.markSeen(
        trigger.id,
        fresh.map((item) => item.id),
      );
  }

  function arm(): void {
    if (stopped || sink === undefined) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    const now = clock.now();
    const soonest = sink
      .eventTriggers()
      .map((trigger) => nextPoll.get(trigger.id) ?? now)
      .reduce<number | undefined>(
        (least, at) => (least === undefined || at < least ? at : least),
        undefined,
      );
    const wait =
      soonest === undefined ? MAX_WAIT_MS : Math.min(MAX_WAIT_MS, Math.max(0, soonest - now));
    timer = clock.setTimeout(() => {
      timer = undefined;
      pass();
    }, wait);
  }

  /** Poll every Trigger that is due; the next wait is planned before any call is made. */
  function pass(): void {
    if (stopped || sink === undefined) return;
    const now = clock.now();
    working = true;
    const due = sink.eventTriggers().filter((trigger) => (nextPoll.get(trigger.id) ?? now) <= now);
    for (const trigger of due) {
      nextPoll.set(trigger.id, now + (trigger.event?.intervalMinutes ?? 5) * MINUTE);
    }
    working = false;
    arm();
    for (const trigger of due) {
      queue = queue
        .then(() => check(trigger.id, trigger.profileId, now))
        .catch((error: unknown) => {
          options.onError(error);
        });
    }
  }

  return {
    kind: "poll" as const,

    start(target: EventSink): void {
      sink = target;
      unsubscribe = store.onChange(() => {
        if (!working) arm();
      });
      arm();
    },

    /**
     * Record what the Connector has now as seen, so that only later items run the Trigger. Called
     * when an event Trigger is created; a Connector that does not answer is recorded by its
     * first successful poll.
     */
    async baseline(trigger: StoredTrigger): Promise<void> {
      if (trigger.event === undefined) return;
      const now = clock.now();
      nextPoll.set(trigger.id, now + trigger.event.intervalMinutes * MINUTE);
      queue = queue
        .then(() => check(trigger.id, trigger.profileId, now))
        .catch((error: unknown) => {
          options.onError(error);
        });
      await queue;
    },

    stop(): void {
      stopped = true;
      unsubscribe?.();
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
    },
  };
}

export type PollSource = ReturnType<typeof createPollSource>;

export interface EventDirectoryOptions {
  connectors: Pick<RemoteConnectors, "eventConnectorsFor">;
  /** What a Profile's Agent may use; the Main Agent when `agentId` is absent. */
  accessFor(profileId: string, agentId?: string): ConnectorAccess | undefined;
  namedEvents?: NamedEvents;
}

/** Why a Connector event could not be chosen. */
export type EventRefusal =
  "connector_not_available" | "unknown_event" | "invalid_minutes" | "invalid_parameter";

/** The named events a Profile may pick, and the check that a pick is one of them. */
export function createEventDirectory(options: EventDirectoryOptions) {
  const namedEvents = options.namedEvents ?? NAMED_EVENTS;
  return {
    /** The named events of every Connector the Profile may use. */
    catalog(profileId: string): TriggerEventCatalog {
      const access = options.accessFor(profileId);
      if (access === undefined) return { connectors: [] };
      return {
        connectors: options.connectors.eventConnectorsFor(access).flatMap((connector) => {
          const rows =
            connector.serverName === undefined ? [] : (namedEvents[connector.serverName] ?? []);
          if (rows.length === 0) return [];
          return [
            {
              connectorId: connector.id,
              connectorName: connector.name,
              events: rows.map((row) => ({
                key: row.key,
                name: row.name,
                ...(row.minutes === undefined ? {} : { minutes: row.minutes }),
                ...(row.parameter === undefined ? {} : { parameter: row.parameter }),
              })),
            },
          ];
        }),
      };
    },

    /** Check a chosen event against the Connectors the Profile's Agent may use. */
    resolve(
      profileId: string,
      agentId: string,
      source: TriggerEventSource,
    ): { ok: true; view: TriggerEventSourceView } | { ok: false; error: EventRefusal } {
      const access = options.accessFor(profileId, agentId);
      const connector =
        access === undefined
          ? undefined
          : options.connectors.eventConnectorsFor(access).find((c) => c.id === source.connectorId);
      if (connector === undefined) return { ok: false, error: "connector_not_available" };
      const row = rowFor(namedEvents, connector.serverName, source.key);
      if (row === undefined) return { ok: false, error: "unknown_event" };
      const { minutes } = row;
      if (
        minutes === undefined
          ? source.minutes !== undefined
          : source.minutes !== undefined &&
            (source.minutes < minutes.min || source.minutes > minutes.max)
      ) {
        return { ok: false, error: "invalid_minutes" };
      }
      // An event that asks for a name needs one; any other takes none.
      if ((row.parameter === undefined) !== (source.parameter === undefined)) {
        return { ok: false, error: "invalid_parameter" };
      }
      const chosen = minutes === undefined ? undefined : (source.minutes ?? minutes.default);
      return {
        ok: true,
        view: {
          connectorId: source.connectorId,
          connectorName: connector.name,
          key: source.key,
          ...(chosen === undefined ? {} : { minutes: chosen }),
          ...(source.parameter === undefined ? {} : { parameter: source.parameter }),
          intervalMinutes: source.intervalMinutes,
          label: row.label(chosen, source.parameter),
        },
      };
    },
  };
}

export type EventDirectory = ReturnType<typeof createEventDirectory>;
