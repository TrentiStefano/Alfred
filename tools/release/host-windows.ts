import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import {
  activateHost,
  checkHostPayload,
  independentHostPaths,
  releaseVersionPattern,
  upgradeHost,
  type HostService,
} from "./host-upgrade.ts";

interface Instance {
  state: string;
  port: number;
  envFile?: string;
}

const execute = promisify(execFile);
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

class WindowsService implements HostService {
  private readonly taskName: string;

  private readonly root: string;
  private readonly instance: Instance;

  constructor(root: string, instance: Instance) {
    this.root = root;
    this.instance = instance;
    this.taskName = `Alfred Host ${createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 12)}`;
  }

  private async powershell(script: string, executable?: string): Promise<string> {
    const { stdout } = await execute(
      join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from("$ErrorActionPreference = 'Stop'\n" + script, "utf16le").toString("base64"),
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          ALFRED_TASK_NAME: this.taskName,
          ALFRED_TASK_ROOT: this.root,
          ...(executable ? { ALFRED_TASK_EXECUTABLE: executable } : {}),
        },
      },
    );
    return stdout.trim();
  }

  private async status(): Promise<string> {
    return this.powershell("(Get-ScheduledTask -TaskName $env:ALFRED_TASK_NAME).State");
  }

  async health(): Promise<Response | undefined> {
    return fetch(`http://127.0.0.1:${String(this.instance.port)}/health`, {
      signal: AbortSignal.timeout(2000),
      redirect: "error",
    }).catch(() => undefined);
  }

  private async waitFor(
    condition: () => Promise<boolean>,
    milliseconds: number,
    message: string,
  ): Promise<void> {
    const deadline = Date.now() + milliseconds;
    do {
      if (await condition()) return;
      await pause(500);
    } while (Date.now() < deadline);
    throw new Error(message);
  }

  async stage(installer: string, directory: string): Promise<void> {
    await execute(
      installer,
      [`/DIR=${directory}`, "/ALFRED_STAGE=1", "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
      { windowsHide: true, timeout: 120_000 },
    );
  }

  async drain(): Promise<void> {
    const requestId = randomUUID();
    const control = join(this.root, "control");
    const request = join(control, "drain.request");
    const ack = join(control, "drain.ack");
    if ((await this.status()) === "Ready") {
      if (await this.health()) throw new Error("An unmanaged daemon is using the configured port");
      return;
    }
    const temp = join(control, `${requestId}.request`);
    await writeFile(temp, requestId, { flag: "wx" });
    await rename(temp, request);
    try {
      await this.waitFor(
        async () => {
          const acknowledged = await readFile(ack, "utf8").catch(() => "");
          return (
            acknowledged.trim() === requestId &&
            (await this.status()) === "Ready" &&
            !(await this.health())
          );
        },
        600_000,
        "Alfred did not finish its work before the update deadline",
      );
    } finally {
      await rm(request, { force: true });
    }
  }

  async start(version: string): Promise<void> {
    const node = join(this.root, "versions", version, "node", "node.exe");
    await this.powershell(
      `
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:ALFRED_TASK_EXECUTABLE -Argument 'launch.ts' -WorkingDirectory $env:ALFRED_TASK_ROOT
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $owner
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $owner -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $env:ALFRED_TASK_NAME -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $env:ALFRED_TASK_NAME
`,
      node,
    );
    await this.waitFor(
      async () => {
        const response = await this.health();
        if (!response?.ok) return false;
        const health = (await response.json()) as { ok?: boolean; releaseVersion?: string };
        if (health.ok !== true || health.releaseVersion !== version) return false;
        const web = await fetch(`http://127.0.0.1:${String(this.instance.port)}/`, {
          signal: AbortSignal.timeout(2000),
          redirect: "error",
        }).catch(() => undefined);
        const html = web?.ok ? await web.text() : "";
        return html.includes("alfred-daemon") && html.includes("flutter_bootstrap.js");
      },
      60_000,
      `Alfred ${version} did not pass startup checks`,
    );
  }

  async stop(): Promise<void> {
    await this.powershell("Disable-ScheduledTask -TaskName $env:ALFRED_TASK_NAME | Out-Null");
    if ((await this.status()) !== "Ready") {
      await this.powershell("Stop-ScheduledTask -TaskName $env:ALFRED_TASK_NAME");
    }
    await this.waitFor(
      async () => (await this.status()) !== "Running" && !(await this.health()),
      30_000,
      "The failed host release did not stop",
    );
  }
}

async function setup(
  rootPath: string,
  statePath: string,
  portText: string,
  envFile?: string,
): Promise<void> {
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid daemon port");
  await mkdir(rootPath, { recursive: true });
  await mkdir(statePath, { recursive: true });
  const { root, state } = await independentHostPaths(rootPath, statePath);
  const instance: Instance = {
    state,
    port,
    ...(envFile ? { envFile: await realpath(envFile) } : {}),
  };
  await independentHostPaths(root, packageRoot);
  const service = new WindowsService(root, instance);
  if (await service.health()) throw new Error("Stop the existing daemon before host setup");
  const host = await checkHostPayload(packageRoot);
  const lock = join(root, "update-lock");
  await mkdir(lock);
  try {
    await writeFile(join(root, "instance.json"), JSON.stringify(instance, null, 2), { flag: "wx" });
    await mkdir(join(root, "control"), { mode: 0o700 });
    await mkdir(join(root, "versions"));
    await cp(packageRoot, join(root, "versions", host.version), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await cp(join(packageRoot, "management", "host-launch.ts"), join(root, "launch.ts"), {
      force: false,
      errorOnExist: true,
    });
    await activateHost(root, host.version);
    await service.start(host.version);
    process.stdout.write(`Alfred host ${host.version} started on port ${String(port)}.\n`);
  } finally {
    await rmdir(lock);
  }
}

async function main(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Run host management on Windows");
  const [command, rootPath, ...args] = process.argv.slice(2);
  if (rootPath && command === "setup" && args[0] && args[1] && args.length <= 3) {
    await setup(resolve(rootPath), resolve(args[0]), args[1], args[2]);
    return;
  }
  if (rootPath && command === "start" && args.length === 0) {
    const root = await realpath(rootPath);
    const instance = JSON.parse(await readFile(join(root, "instance.json"), "utf8")) as Instance;
    const version = (await readFile(join(root, "active-version"), "utf8")).trim();
    if (!releaseVersionPattern.test(version)) throw new Error("Invalid installed host version");
    const lock = join(root, "update-lock");
    await mkdir(lock);
    try {
      await new WindowsService(root, instance).start(version);
    } finally {
      await rmdir(lock);
    }
    return;
  }
  if (rootPath && command === "update" && args[0] && args[1] && args[2] && args.length === 3) {
    const root = await realpath(rootPath);
    const instance = JSON.parse(await readFile(join(root, "instance.json"), "utf8")) as Instance;
    const backup = await upgradeHost({
      root,
      state: instance.state,
      manifest: await readFile(args[0]),
      signature: Buffer.from(await readFile(args[1], "utf8"), "base64"),
      installer: resolve(args[2]),
      service: new WindowsService(root, instance),
    });
    process.stdout.write(`Alfred updated. Pre-upgrade backup: ${backup}\n`);
    return;
  }
  throw new Error(
    "Usage: host-windows.ts setup <deployment> <state> <port> [env-file] or update <deployment> <manifest> <signature> <installer> or start <deployment>",
  );
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : "Host management failed") + "\n");
  process.exitCode = 1;
});
