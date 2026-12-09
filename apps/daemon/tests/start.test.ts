import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const START_PATH = fileURLToPath(new URL("../start.ts", import.meta.url));

let child: ChildProcess | undefined;
let dataDir: string | undefined;

afterEach(async () => {
  if (child !== undefined && child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  child = undefined;
  if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

describe("daemon start command", () => {
  it("starts serving on a fresh data directory", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-start-"));
    const started = spawn(process.execPath, [START_PATH], {
      env: {
        ...process.env,
        ALFRED_DATA_DIR: dataDir,
        ALFRED_DAEMON_HOST: "127.0.0.1",
        ALFRED_DAEMON_PORT: "0",
        ALFRED_WEB_ROOT: join(dataDir, "no-web-build"),
        ALFRED_SEARXNG_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = started;
    let stderr = "";
    started.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const exitedEarly = once(started, "exit").then(([code]) => {
      throw new Error(`The daemon exited with code ${String(code)} before serving:\n${stderr}`);
    });
    const listening = (async () => {
      for await (const line of createInterface({ input: started.stdout, crlfDelay: Infinity })) {
        if (line.startsWith("alfred-daemon listening on")) return line;
      }
      throw new Error(`The daemon closed its output before serving:\n${stderr}`);
    })();

    expect(await Promise.race([listening, exitedEarly])).toMatch(/^alfred-daemon listening on /);
  });

  it("does not start with an invalid Subagent file, and names the file", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "alfred-start-"));
    const brokenPath = join(dataDir, "agents", "broken.md");
    mkdirSync(dirname(brokenPath), { recursive: true });
    writeFileSync(brokenPath, "---\nname: Broken\n---\n\nNo description.\n");
    const started = spawn(process.execPath, [START_PATH], {
      env: {
        ...process.env,
        ALFRED_DATA_DIR: dataDir,
        ALFRED_DAEMON_HOST: "127.0.0.1",
        ALFRED_DAEMON_PORT: "0",
        ALFRED_WEB_ROOT: join(dataDir, "no-web-build"),
        ALFRED_SEARXNG_ENABLED: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = started;
    let stdout = "";
    let stderr = "";
    started.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    started.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const [code] = (await once(started, "exit")) as [number | null];

    expect(code).not.toBe(0);
    expect(stderr).toContain(brokenPath);
    expect(stdout).not.toContain("listening");
  });
});
