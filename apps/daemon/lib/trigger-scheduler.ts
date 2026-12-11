import {
  TRIGGER_MAX_RUNS_PER_HOUR,
  type TriggerRun,
  type TriggerRunEvent,
  type TriggerRunReason,
} from "@alfred/protocol";
import { MAIN_AGENT_ID } from "./agent-config.ts";
import type { AgentRuntime, TriggerRunOutcome } from "./agent-runtime.ts";
import type { ApprovalStore } from "./approvals.ts";
import type { FollowUpStore } from "./follow-ups.ts";
import type { ConnectorClock } from "./remote-connectors.ts";
import { latestDue, nextDue } from "./trigger-schedule.ts";
import type { EventSink, EventSource } from "./trigger-events.ts";
import {
  isTriggerThread,
  type StoredTrigger,
  type StoredTriggerRun,
  type TriggerStore,
} from "./triggers.ts";
import type { WorkAdmission } from "./work-admission.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";

/** The longest single wait: a later due time is simply checked again after it. */
const MAX_WAIT_MS = 60 * 60 * 1000;
/** How long to wait before trying again when a run could not start, such as during a host update. */
const RETRY_MS = 60 * 1000;
/** A due time more than this late (Alfred was off) is not run on its own: the Profile is asked. */
export const MISSED_AFTER_MS = 6 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

/** A Trigger the scheduler paused because it ran too often, as the notifier hears it. */
export interface TriggerPaused {
  trigger: StoredTrigger;
  reason: string;
}

/** A run that just ended, as the notifier hears it. */
export interface TriggerRunEnded {
  trigger: StoredTrigger;
  run: StoredTriggerRun;
  /** The Agent's final reply of a run that finished; empty for one that failed. */
  reply: string;
}

/** A due time that was not run because Alfred was off; its Profile is asked what to do. */
export interface TriggerRunMissed {
  trigger: StoredTrigger;
  run: StoredTriggerRun;
  /** What the notification says, such as "Morning Briefing didn't run at 07:30 (Alfred was off)." */
  text: string;
}

export interface TriggerSchedulerOptions {
  store: TriggerStore;
  /** The runtime of the Profile's Agent that runs a Trigger. */
  runtimeFor(profileId: string, agentId: string): Promise<AgentRuntime>;
  /** Whether the Profile still has the Agent. */
  hasAgent(profileId: string, agentId: string): boolean;
  clock: ConnectorClock;
  timeZone: string;
  /** What brings Connector events: each source hands its events to the same run path. */
  sources?: readonly EventSource[];
  onError(error: unknown): void;
  /** Approval store, so Trigger runs show when they are waiting for an Approval. */
  approvals?: Pick<ApprovalStore, "subscribeAll" | "hasPendingInThread">;
  /** One-time Follow-ups scheduled by Agents, sharing this scheduler's clock and admission. */
  followUps?: FollowUpStore;
}

/**
 * Runs each Trigger when its schedule comes due, in its own Thread, and records every run. A due
 * time missed while the daemon was off runs once when it starts again, however many were missed.
 */
export function createTriggerScheduler(options: TriggerSchedulerOptions) {
  const { store, followUps, clock, timeZone } = options;
  let timer: unknown;
  let admission: WorkAdmission | undefined;
  let started = false;
  let stopped = false;
  /** Set while due Triggers are being started; the pass plans the next wait itself when done. */
  let passing = false;
  const endListeners = new Set<(ended: TriggerRunEnded) => void>();
  const pauseListeners = new Set<(paused: TriggerPaused) => void>();

  /**
   * Whether the Trigger already ran its limit in the last hour (since it was last resumed or
   * edited); if so it is paused with a reason, and the listeners hear it once.
   */
  function pausedForRunningTooOften(trigger: StoredTrigger): boolean {
    const now = clock.now();
    const since = Math.max(now - HOUR_MS, trigger.updatedAt);
    const recent = store
      .runs(trigger.id)
      // Missed and skipped due times are records, not runs.
      .filter(
        (run) =>
          run.status !== "missed" && run.status !== "skipped" && Date.parse(run.startedAt) >= since,
      ).length;
    if (recent < TRIGGER_MAX_RUNS_PER_HOUR) return false;
    const reason = `It ran more than ${String(TRIGGER_MAX_RUNS_PER_HOUR)} times in one hour, so it was paused.`;
    if (store.pauseWithReason(trigger.profileId, trigger.id, reason, now)) {
      for (const listener of [...pauseListeners]) {
        try {
          listener({ trigger, reason });
        } catch (listenerError) {
          options.onError(listenerError);
        }
      }
    }
    return true;
  }

  const missedListeners = new Set<(missed: TriggerRunMissed) => void>();

  /** Record how a run ended and tell the listeners, once: a run that had ended already is left alone. */
  function finish(
    trigger: StoredTrigger | undefined,
    runId: string,
    status: "done" | "failed",
    error?: string,
    reply = "",
  ): void {
    if (!store.finishRun(runId, status, clock.now(), error)) return;
    const run = store.run(runId);
    if (trigger === undefined || run === undefined) return;
    for (const listener of [...endListeners]) {
      try {
        listener({ trigger, run, reply });
      } catch (listenerError) {
        options.onError(listenerError);
      }
    }
    if (trigger.postInMainChat)
      void postInMainChat(trigger, run, status === "done" ? reply : (error ?? ""));
  }

  /** Post a finished run's Trigger card in the Profile's Main Agent Thread. */
  async function postInMainChat(
    trigger: StoredTrigger,
    run: StoredTriggerRun,
    text: string,
  ): Promise<void> {
    try {
      const main = await options.runtimeFor(trigger.profileId, MAIN_AGENT_ID);
      await main.postTriggerCard?.({
        requestId: run.id,
        card: {
          triggerId: trigger.id,
          runId: run.id,
          triggerName: trigger.name,
          threadId: trigger.threadId,
          finishedAt: run.finishedAt ?? new Date(clock.now()).toISOString(),
          status: run.status === "failed" ? "failed" : "done",
          text,
        },
      });
    } catch (postError) {
      options.onError(postError);
    }
  }

  /** `HH:MM` of `at` in the host's time zone, as a due time is shown. */
  function clockTime(at: number): string {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(at);
  }

  /** Put a missed or skipped due time's card in the Trigger's Thread; a failure is only reported. */
  async function postNote(
    trigger: StoredTrigger,
    run: StoredTriggerRun,
    kind: "missed" | "skipped",
    text: string,
  ): Promise<void> {
    try {
      if (!options.hasAgent(trigger.profileId, trigger.agentId)) return;
      const runtime = await options.runtimeFor(trigger.profileId, trigger.agentId);
      await runtime.postTriggerNote?.({
        threadId: trigger.threadId,
        requestId: run.id,
        card: {
          kind,
          triggerId: trigger.id,
          runId: run.id,
          triggerName: trigger.name,
          scheduledFor: run.scheduledFor ?? run.startedAt,
          text,
        },
      });
    } catch (noteError) {
      options.onError(noteError);
    }
  }

  /** A due time that comes while the previous run is unfinished is skipped, with a card saying so. */
  async function skipOverlap(trigger: StoredTrigger, due: number): Promise<void> {
    const run = store.recordUnrun(
      trigger,
      "skipped",
      clock.now(),
      due,
      "The previous run was still going.",
    );
    await postNote(
      trigger,
      run,
      "skipped",
      `${trigger.name} skipped its ${clockTime(due)} run: the previous run was still going.`,
    );
  }

  /** A due time long past: record it as missed, ask in the Thread, and notify once. */
  async function recordMissed(trigger: StoredTrigger, due: number): Promise<void> {
    const run = store.recordUnrun(trigger, "missed", clock.now(), due);
    const text = `${trigger.name} didn't run at ${clockTime(due)} (Alfred was off).`;
    await postNote(trigger, run, "missed", text);
    for (const listener of [...missedListeners]) {
      try {
        listener({ trigger, run, text });
      } catch (listenerError) {
        options.onError(listenerError);
      }
    }
  }

  /** Missed runs nobody answered become skipped once the Trigger's next due time has come. */
  function expireMissed(trigger: StoredTrigger, now: number): void {
    if (trigger.schedule === undefined) return;
    for (const run of store.missedRuns(trigger.id)) {
      if (run.scheduledFor === undefined) continue;
      const next = nextDue(trigger.schedule, Date.parse(run.scheduledFor), timeZone);
      if (next !== undefined && next <= now) store.skipMissed(run.id, now);
    }
  }

  /** When `trigger` runs next: the first due time after the last one handled. */
  function nextRunAt(trigger: StoredTrigger): number | undefined {
    if (trigger.deleted || trigger.paused || trigger.schedule === undefined) return undefined;
    return nextDue(trigger.schedule, trigger.lastDueAt ?? trigger.createdAt, timeZone);
  }

  /** Whether a "once" Trigger has nothing left to run, a paused one included. */
  function finished(trigger: StoredTrigger): boolean {
    return (
      trigger.schedule?.kind === "once" &&
      nextDue(trigger.schedule, trigger.lastDueAt ?? trigger.createdAt, timeZone) === undefined
    );
  }

  /** Admit a run into the Trigger's Thread and record how it ends. */
  async function begin(
    trigger: StoredTrigger,
    reason: TriggerRunReason,
    scheduledFor?: number,
    event?: TriggerRunEvent,
    /** A missed run the Profile answered with "Run now": it becomes this run. */
    missedRunId?: string,
  ): Promise<StoredTriggerRun | undefined> {
    if (pausedForRunningTooOften(trigger)) return undefined;
    const leave = admission?.enter();
    if (admission !== undefined && leave === undefined) return undefined;
    const run =
      missedRunId === undefined
        ? store.startRun(trigger, reason, clock.now(), scheduledFor, event)
        : store.takeMissed(missedRunId, clock.now());
    if (run === undefined) {
      leave?.();
      return undefined;
    }
    try {
      if (!options.hasAgent(trigger.profileId, trigger.agentId)) {
        finish(trigger, run.id, "failed", "Its Agent no longer exists.");
        return run;
      }
      const runtime = await options.runtimeFor(trigger.profileId, trigger.agentId);
      if (runtime.runTrigger === undefined) {
        finish(trigger, run.id, "failed", "Its Agent can't run Triggers.");
        return run;
      }
      const { settled } = await runtime.runTrigger({
        threadId: trigger.threadId,
        requestId: run.id,
        run: {
          card: {
            triggerId: trigger.id,
            runId: run.id,
            triggerName: trigger.name,
            reason,
            ...(run.scheduledFor === undefined ? {} : { scheduledFor: run.scheduledFor }),
            ...(event === undefined ? {} : { event }),
          },
          instructions: trigger.instructions,
        },
      });
      follow(trigger, run.id, settled);
    } catch (error) {
      finish(trigger, run.id, "failed", plainReason(error));
    } finally {
      leave?.();
    }
    return run;
  }

  function follow(trigger: StoredTrigger, runId: string, settled: Promise<TriggerRunOutcome>) {
    void settled
      .then((outcome) => {
        if (outcome.ok) finish(trigger, runId, "done", undefined, outcome.reply);
        else finish(trigger, runId, "failed", outcome.reason);
      })
      .catch((error: unknown) => {
        // A wait cut short by a shutdown records nothing: the run is rejoined at the next start.
        if (!stopped) finish(trigger, runId, "failed", plainReason(error));
      });
  }

  function followFollowUp(
    followUpId: string,
    settled: Promise<{ ok: true } | { ok: false; reason: string }>,
  ) {
    void settled
      .then((outcome) => {
        if (outcome.ok) followUps?.finish(followUpId, "done");
        else followUps?.finish(followUpId, "failed", outcome.reason);
      })
      .catch((error: unknown) => {
        if (!stopped) followUps?.finish(followUpId, "failed", plainReason(error));
      });
  }

  /** Rejoin runs a previous daemon left going, so they are recorded when they end. */
  async function rejoin(): Promise<void> {
    for (const run of store.unfinishedRuns()) {
      const trigger = store.get(run.profileId, run.triggerId);
      try {
        if (trigger === undefined) throw new Error("Its Trigger no longer exists.");
        const runtime = await options.runtimeFor(trigger.profileId, trigger.agentId);
        if (runtime.runTrigger === undefined) throw new Error("Its Agent can't run Triggers.");
        const { settled } = await runtime.runTrigger({
          threadId: trigger.threadId,
          requestId: run.id,
        });
        if (options.approvals !== undefined) {
          store.setRunStatus(
            run.triggerId,
            options.approvals.hasPendingInThread(trigger.threadId) ? "waiting_approval" : "running",
          );
        }
        follow(trigger, run.id, settled);
      } catch (error) {
        finish(trigger, run.id, "failed", plainReason(error));
      }
    }
    for (const item of followUps?.unfinished() ?? []) {
      try {
        if (!options.hasAgent(item.profileId, item.agentId)) {
          throw new Error("Its Agent no longer exists.");
        }
        const runtime = await options.runtimeFor(item.profileId, item.agentId);
        if (runtime.runFollowUp === undefined) throw new Error("Its Agent can't run Follow-ups.");
        const { settled } = await runtime.runFollowUp({
          threadId: item.threadId,
          requestId: `followup:${item.id}`,
        });
        followFollowUp(item.id, settled);
      } catch (error) {
        followUps?.finish(item.id, "failed", plainReason(error));
      }
    }
  }

  /** Start every Trigger whose due time has come; returns whether one must be tried again. */
  async function runDue(): Promise<boolean> {
    let retry = false;
    passing = true;
    try {
      const now = clock.now();
      for (const trigger of store.active()) {
        if (trigger.schedule === undefined) continue;
        expireMissed(trigger, now);
        const due = latestDue(
          trigger.schedule,
          trigger.lastDueAt ?? trigger.createdAt,
          now,
          timeZone,
        );
        if (due === undefined) continue;
        if (admission !== undefined && !admission.accepting) {
          retry = true;
          continue;
        }
        // Handled before the run starts, so its due time is never started twice.
        store.markDue(trigger.id, due);
        if (store.hasUnfinishedRun(trigger.id)) {
          await skipOverlap(trigger, due);
        } else if (now - due >= MISSED_AFTER_MS) {
          await recordMissed(trigger, due);
        } else {
          await begin(trigger, "scheduled", due);
        }
      }
      for (const item of followUps?.due(now) ?? []) {
        if (admission !== undefined && !admission.accepting) {
          retry = true;
          continue;
        }
        if (!followUps?.markRunning(item.id)) continue;
        const leave = admission?.enter();
        if (admission !== undefined && leave === undefined) {
          retry = true;
          continue;
        }
        try {
          if (!options.hasAgent(item.profileId, item.agentId)) {
            followUps.finish(item.id, "failed", "Its Agent no longer exists.");
            continue;
          }
          const runtime = await options.runtimeFor(item.profileId, item.agentId);
          if (runtime.runFollowUp === undefined) {
            followUps.finish(item.id, "failed", "Its Agent can't run Follow-ups.");
            continue;
          }
          const { settled } = await runtime.runFollowUp({
            threadId: item.threadId,
            requestId: `followup:${item.id}`,
            note: item.note,
          });
          followFollowUp(item.id, settled);
        } catch (error) {
          followUps.finish(item.id, "failed", plainReason(error));
        } finally {
          leave?.();
        }
      }
    } finally {
      passing = false;
    }
    return retry;
  }

  function arm(retry = false): void {
    if (!started || stopped) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    const now = clock.now();
    const nextTrigger = store
      .active()
      .map(nextRunAt)
      .filter((at): at is number => at !== undefined)
      .reduce<number | undefined>(
        (soonest, at) => (soonest === undefined || at < soonest ? at : soonest),
        undefined,
      );
    const nextFollowUp = followUps?.nextDue();
    const next =
      nextTrigger === undefined
        ? nextFollowUp
        : nextFollowUp === undefined
          ? nextTrigger
          : Math.min(nextTrigger, nextFollowUp);
    const wait = Math.min(
      retry ? RETRY_MS : MAX_WAIT_MS,
      next === undefined ? MAX_WAIT_MS : Math.max(0, next - now),
    );
    timer = clock.setTimeout(() => {
      timer = undefined;
      void runDue()
        .then((again) => {
          arm(again);
        })
        .catch((error: unknown) => {
          options.onError(error);
          arm(true);
        });
    }, wait);
  }

  const unsubscribe = store.onChange(() => {
    if (!passing) arm();
  });
  const unsubscribeApprovals = options.approvals?.subscribeAll((approval) => {
    if (!isTriggerThread(approval.threadId)) return;
    const triggerId = approval.threadId.slice("trigger:".length);
    if (approval.status === "pending") {
      store.setRunStatus(triggerId, "waiting_approval");
    } else if (!options.approvals?.hasPendingInThread(approval.threadId)) {
      store.setRunStatus(triggerId, "running");
    }
  });

  /** The one path from an event with items to a run, whatever source brought it. */
  const sink: EventSink = {
    eventTriggers: () => store.active().filter((trigger) => trigger.event !== undefined),
    async emit(batch) {
      const trigger = store.active().find((candidate) => candidate.id === batch.triggerId);
      const onEvent =
        trigger !== undefined &&
        (trigger.event !== undefined || trigger.alfredEvent !== undefined || trigger.webhook);
      if (trigger === undefined || !onEvent) return false;
      const connectorName =
        trigger.event?.connectorName ?? (trigger.alfredEvent ? "Alfred" : undefined);
      const run = await begin(trigger, "event", undefined, {
        name: batch.eventName,
        ...(connectorName === undefined ? {} : { connectorName }),
        items: batch.items,
      });
      return run !== undefined;
    },
  };
  const unsubscribeFollowUps = followUps?.onChange(() => {
    if (!passing) arm();
  });

  return {
    nextRunAt,
    finished,

    /** Hear each run as it ends, done or failed, once; returns a function that stops listening. */
    onRunEnded(listener: (ended: TriggerRunEnded) => void): () => void {
      endListeners.add(listener);
      return () => endListeners.delete(listener);
    },

    /** Hear each Trigger the scheduler pauses for running too often; returns a function that stops listening. */
    onPaused(listener: (paused: TriggerPaused) => void): () => void {
      pauseListeners.add(listener);
      return () => pauseListeners.delete(listener);
    },

    /** Hear each due time that was missed while Alfred was off; returns a function that stops listening. */
    onRunMissed(listener: (missed: TriggerRunMissed) => void): () => void {
      missedListeners.add(listener);
      return () => missedListeners.delete(listener);
    },

    /**
     * Answer a missed run with "Run now": it runs as a manual run, so its card says "Run now".
     * `"not_missed"` when it was answered already.
     */
    async runMissed(
      trigger: StoredTrigger,
      runId: string,
    ): Promise<TriggerRun | "not_missed" | undefined> {
      const missed = store.run(runId);
      if (missed?.triggerId !== trigger.id || missed.status !== "missed") return "not_missed";
      const run = await begin(trigger, "manual", undefined, undefined, runId);
      return run ?? (store.run(runId)?.status === "missed" ? undefined : "not_missed");
    },

    /** Answer a missed run with "Skip"; `false` when it was answered already. */
    skipMissed(trigger: StoredTrigger, runId: string): boolean {
      const missed = store.run(runId);
      if (missed?.triggerId !== trigger.id) return false;
      return store.skipMissed(runId, clock.now());
    },

    /** Start running Triggers, admitting their runs through `workAdmission` when given. */
    start(workAdmission?: WorkAdmission): void {
      if (started || stopped) return;
      started = true;
      admission = workAdmission;
      for (const source of options.sources ?? []) source.start(sink);
      // Planned at once, so a due time that comes while old runs are rejoined is not missed.
      arm();
      void rejoin()
        .then(() => runDue())
        .then((again) => {
          arm(again);
        })
        .catch((error: unknown) => {
          options.onError(error);
          arm(true);
        });
    },

    /** Run a Trigger now; `undefined` while Alfred is preparing a host update. */
    async runNow(trigger: StoredTrigger): Promise<TriggerRun | undefined> {
      return await begin(trigger, "manual");
    },

    stop(): void {
      stopped = true;
      for (const source of options.sources ?? []) source.stop();
      unsubscribe();
      unsubscribeApprovals?.();
      unsubscribeFollowUps?.();
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
    },
  };
}

export type TriggerScheduler = ReturnType<typeof createTriggerScheduler>;

function plainReason(error: unknown): string {
  return sanitizeErrorMessage(
    error instanceof Error ? error.message : String(error),
    "The run could not start.",
  );
}
