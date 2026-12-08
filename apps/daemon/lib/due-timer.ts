/** setTimeout cannot wait longer than about 24 days; a later time is checked again after this. */
const MAX_WAIT_MS = 60 * 60 * 1000;

/** How long to wait before running again after a run reported a failure. */
const RETRY_AFTER_FAILURE_MS = 60 * 1000;

export interface DueTimerOptions {
  /** When the next run is due, in epoch milliseconds, or undefined when nothing is waiting. */
  next(): number | undefined;
  now(): number;
  /** Does whatever is due. Returns true if something failed and is still due. */
  run(): boolean;
  onError(error: unknown): void;
}

/**
 * Runs `run` now, then again whenever `next()` comes due, for work recorded durably elsewhere (such
 * as expiring Approvals). Call `arm` when something new is recorded. A failed run is retried a
 * minute later rather than at once, so a stuck item never spins.
 */
export function startDueTimer(options: DueTimerOptions): { arm(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function fire(): void {
    timer = undefined;
    if (stopped) return;
    let failed = true;
    try {
      failed = options.run();
    } catch (error) {
      options.onError(error);
    }
    arm(failed ? RETRY_AFTER_FAILURE_MS : 0);
  }

  function arm(minimumWaitMs = 0): void {
    if (stopped || timer !== undefined) return;
    const next = options.next();
    if (next === undefined) return;
    const wait = Math.max(next - options.now(), minimumWaitMs, 0);
    timer = setTimeout(fire, Math.min(wait, MAX_WAIT_MS));
    timer.unref();
  }

  fire();
  return {
    arm: () => {
      arm();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
