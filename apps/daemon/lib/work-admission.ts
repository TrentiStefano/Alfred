/** Stops new Agent work and waits until every admitted submission has settled. */
export interface WorkAdmission {
  enter(): (() => void) | undefined;
  drain(): Promise<void>;
  reopen(): void;
  readonly accepting: boolean;
  readonly active: number;
}

export function createWorkAdmission(): WorkAdmission {
  let accepting = true;
  let active = 0;
  let drainPromise: Promise<void> | undefined;
  let resolveDrain: (() => void) | undefined;

  function resolveCurrentDrain(): void {
    resolveDrain?.();
    resolveDrain = undefined;
    drainPromise = undefined;
  }

  return {
    get accepting() {
      return accepting;
    },
    get active() {
      return active;
    },
    enter() {
      if (!accepting) return undefined;
      active += 1;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        active -= 1;
        if (active === 0 && !accepting) resolveCurrentDrain();
      };
    },
    async drain() {
      if (!accepting && drainPromise !== undefined) return drainPromise;
      accepting = false;
      if (active === 0) return;
      drainPromise = new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
      return drainPromise;
    },
    reopen() {
      accepting = true;
      resolveCurrentDrain();
    },
  };
}
