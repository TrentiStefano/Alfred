import type { TriggerRun, TriggerRunReason } from "@alfred/protocol";
import type { AgentRuntime } from "./agent-runtime.ts";
import type { FollowUpStore } from "./follow-ups.ts";
import type { ConnectorClock } from "./remote-connectors.ts";
import { latestDue, nextDue } from "./trigger-schedule.ts";
import type { StoredTrigger, StoredTriggerRun, TriggerStore } from "./triggers.ts";
import type { WorkAdmission } from "./work-admission.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";

/** The longest single wait: a later due time is simply checked again after it. */
const MAX_WAIT_MS = 60 * 60 * 1000;
/** How long to wait before trying again when a run could not start, such as during a host update. */
const RETRY_MS = 60 * 1000;

export interface TriggerSchedulerOptions {
  store: TriggerStore;
  /** The runtime of the Profile's Agent that runs a Trigger. */
  runtimeFor(profileId: string, agentId: string): Promise<AgentRuntime>;
  /** Whether the Profile still has the Agent. */
  hasAgent(profileId: string, agentId: string): boolean;
  clock: ConnectorClock;
  timeZone: string;
  onError(error: unknown): void;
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

  /** When `trigger` runs next: the first due time after the last one handled. */
  function nextRunAt(trigger: StoredTrigger): number | undefined {
    if (trigger.deleted) return undefined;
    return nextDue(trigger.schedule, trigger.lastDueAt ?? trigger.createdAt, timeZone);
  }

  /** Admit a run into the Trigger's Thread and record how it ends. */
  async function begin(
    trigger: StoredTrigger,
    reason: TriggerRunReason,
    scheduledFor?: number,
  ): Promise<StoredTriggerRun | undefined> {
    const leave = admission?.enter();
    if (admission !== undefined && leave === undefined) return undefined;
    const run = store.startRun(trigger, reason, clock.now(), scheduledFor);
    try {
      if (!options.hasAgent(trigger.profileId, trigger.agentId)) {
        store.finishRun(run.id, "failed", clock.now(), "Its Agent no longer exists.");
        return run;
      }
      const runtime = await options.runtimeFor(trigger.profileId, trigger.agentId);
      if (runtime.runTrigger === undefined) {
        store.finishRun(run.id, "failed", clock.now(), "Its Agent can't run Triggers.");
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
          },
          instructions: trigger.instructions,
        },
      });
      follow(run.id, settled);
    } catch (error) {
      store.finishRun(run.id, "failed", clock.now(), plainReason(error));
    } finally {
      leave?.();
    }
    return run;
  }

  function follow(runId: string, settled: Promise<{ ok: true } | { ok: false; reason: string }>) {
    void settled
      .then((outcome) => {
        if (outcome.ok) store.finishRun(runId, "done", clock.now());
        else store.finishRun(runId, "failed", clock.now(), outcome.reason);
      })
      .catch((error: unknown) => {
        // A wait cut short by a shutdown records nothing: the run is rejoined at the next start.
        if (!stopped) store.finishRun(runId, "failed", clock.now(), plainReason(error));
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
        follow(run.id, settled);
      } catch (error) {
        store.finishRun(run.id, "failed", clock.now(), plainReason(error));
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
        await begin(trigger, "scheduled", due);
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
  const unsubscribeFollowUps = followUps?.onChange(() => {
    if (!passing) arm();
  });

  return {
    nextRunAt,

    /** Start running Triggers, admitting their runs through `workAdmission` when given. */
    start(workAdmission?: WorkAdmission): void {
      if (started || stopped) return;
      started = true;
      admission = workAdmission;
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
      unsubscribe();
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
