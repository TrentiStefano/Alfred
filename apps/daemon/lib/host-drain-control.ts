import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaemonServer } from "./http-server.ts";

export interface HostDrainControlOptions {
  directory: string;
  server: DaemonServer;
  beforeClose(): void;
  onError(error: unknown): void;
  /** Runs `poll` repeatedly and returns how to stop. Defaults to every 100 ms. */
  schedule?: (poll: () => Promise<void>) => () => void;
}

function everyTenthOfASecond(poll: () => Promise<void>): () => void {
  const timer = setInterval(() => void poll(), 100);
  timer.unref();
  void poll();
  return () => {
    clearInterval(timer);
  };
}

/** Finished work stays unseen until I/O callbacks run, so a busy drain never blocks a poll. */
function settledNow(promise: Promise<void>): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(resolve, false)),
  ]);
}

/**
 * Watches private, same-account IPC used by the local Windows updater: a
 * `drain.request` holding a request id stops new Agent work; once active work
 * finishes the daemon closes and writes the id to `drain.ack`. Withdrawing the
 * request before then reopens Alfred.
 */
export function watchHostDrainControl(options: HostDrainControlOptions): () => void {
  let stopped = false;
  let handledRequest: string | undefined;
  let drain: Promise<void> | undefined;
  let polling = false;
  const isStopped = (): boolean => stopped;
  const requestPath = join(options.directory, "drain.request");
  const ackPath = join(options.directory, "drain.ack");

  const resume = (): void => {
    options.server.resumeWork();
    handledRequest = undefined;
    drain = undefined;
  };

  const poll = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    try {
      let request: string | undefined;
      try {
        request = (await readFile(requestPath, "utf8")).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      if (request === undefined || !/^[a-f0-9-]{16,80}$/i.test(request)) {
        if (handledRequest !== undefined && drain !== undefined) resume();
        return;
      }
      if (handledRequest !== request) {
        if (drain !== undefined) options.server.resumeWork();
        handledRequest = request;
        drain = options.server.drainWork();
      }
      const activeDrain = drain ?? options.server.drainWork();
      drain = activeDrain;
      if (!(await settledNow(activeDrain))) return;

      const current = (await readFile(requestPath, "utf8")).trim();
      if (current !== request || isStopped()) {
        resume();
        return;
      }
      stopped = true;
      options.beforeClose();
      await options.server.close();
      await mkdir(options.directory, { recursive: true });
      const temporaryPath = `${ackPath}.${request}.tmp`;
      await rm(ackPath, { force: true });
      await writeFile(temporaryPath, request, { encoding: "utf8", flag: "wx" });
      await rename(temporaryPath, ackPath);
    } catch (error) {
      options.onError(error);
      if (!stopped) resume();
    } finally {
      polling = false;
    }
  };

  const stopSchedule = (options.schedule ?? everyTenthOfASecond)(poll);
  return () => {
    stopSchedule();
    if (!stopped && drain !== undefined) options.server.resumeWork();
    stopped = true;
  };
}
