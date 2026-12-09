import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DaemonServer } from "./http-server.ts";

export interface HostDrainControlOptions {
  directory: string;
  server: DaemonServer;
  beforeClose(): void;
  onError(error: unknown): void;
}

/** Watches private, same-account IPC used by the local Windows updater. */
export function watchHostDrainControl(options: HostDrainControlOptions): () => void {
  let stopped = false;
  let handledRequest: string | undefined;
  let drain: Promise<void> | undefined;
  let polling = false;
  const isStopped = (): boolean => stopped;
  const requestPath = join(options.directory, "drain.request");
  const ackPath = join(options.directory, "drain.ack");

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
        if (handledRequest !== undefined && drain !== undefined) {
          options.server.resumeWork();
          handledRequest = undefined;
          drain = undefined;
        }
        return;
      }
      if (handledRequest !== request) {
        if (drain !== undefined) options.server.resumeWork();
        handledRequest = request;
        drain = options.server.drainWork();
      }
      const activeDrain = drain ?? options.server.drainWork();
      drain = activeDrain;
      const completed = await Promise.race([
        activeDrain.then(() => true),
        delay(100).then(() => false),
      ]);
      if (!completed) return;

      const current = (await readFile(requestPath, "utf8")).trim();
      if (current !== request || isStopped()) {
        options.server.resumeWork();
        handledRequest = undefined;
        drain = undefined;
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
      if (!stopped) {
        options.server.resumeWork();
        handledRequest = undefined;
        drain = undefined;
      }
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(() => void poll(), 100);
  timer.unref();
  void mkdir(options.directory, { recursive: true })
    .then(() => poll())
    .catch((error: unknown) => {
      options.onError(error);
    });
  return () => {
    clearInterval(timer);
    if (!stopped && drain !== undefined) options.server.resumeWork();
    stopped = true;
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
