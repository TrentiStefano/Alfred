import { mkdtempSync, rmSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStubAgentRuntime,
  startDaemonServer,
  watchHostDrainControl,
  type DaemonServer,
} from "../index.ts";

/** The local Windows updater asks the daemon to finish its work through the control directory. */
describe("host update drain control", () => {
  let server: DaemonServer | undefined;
  let directory: string | undefined;
  let stopWatching: (() => void) | undefined;

  afterEach(async () => {
    stopWatching?.();
    await server?.close().catch(() => undefined);
    server = undefined;
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  });

  async function busyDaemon() {
    directory = mkdtempSync(join(tmpdir(), "alfred-host-drain-"));
    let finishWork = (): void => {};
    const work = new Promise<void>((resolve) => {
      finishWork = resolve;
    });
    server = await startDaemonServer({
      agentRuntime: { ...createStubAgentRuntime(), waitForIdle: () => work },
    });
    const events: string[] = [];
    let poll: () => Promise<void> = () => Promise.resolve();
    stopWatching = watchHostDrainControl({
      directory,
      server,
      beforeClose: () => events.push("notifications stopped"),
      onError: (error) => events.push(`error ${String(error)}`),
      schedule: (next) => {
        poll = next;
        return () => {};
      },
    });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    return { directory, work, finishWork, events, poll: () => poll(), origin };
  }

  it("waits for active Agent work, then stops the daemon and acknowledges the request", async () => {
    const daemon = await busyDaemon();
    const request = "0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
    await writeFile(join(daemon.directory, "drain.request"), request);

    await daemon.poll();
    await expect(readFile(join(daemon.directory, "drain.ack"), "utf8")).rejects.toThrow();
    expect((await fetch(`${daemon.origin}/health`)).ok).toBe(true);

    daemon.finishWork();
    await daemon.work;
    await daemon.poll();
    expect(await readFile(join(daemon.directory, "drain.ack"), "utf8")).toBe(request);
    expect(daemon.events).toEqual(["notifications stopped"]);
    await expect(fetch(`${daemon.origin}/health`)).rejects.toThrow();
  });

  it("keeps serving when the updater withdraws its request before the work finishes", async () => {
    const daemon = await busyDaemon();
    await writeFile(
      join(daemon.directory, "drain.request"),
      "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d",
    );
    await daemon.poll();
    await rm(join(daemon.directory, "drain.request"));
    await daemon.poll();

    daemon.finishWork();
    await daemon.work;
    await daemon.poll();
    await expect(readFile(join(daemon.directory, "drain.ack"), "utf8")).rejects.toThrow();
    expect((await fetch(`${daemon.origin}/health`)).ok).toBe(true);
    expect(daemon.events).toEqual([]);
  });
});
