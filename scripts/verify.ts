// The single gatekeeper. Exits 0 only if every check passes. Run: `pnpm verify` or `./scripts/verify`.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { assertNoPendingReviewFixes } from "./review-fix.ts";

// A draft still runs every check, so a long-lived integration PR gets real signal;
// the draft gate fails only after the checks have reported.
function isDraftPullRequest(): boolean {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request" || !process.env.GITHUB_EVENT_PATH) {
    return false;
  }
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) as {
    pull_request: { draft: boolean };
  };
  return event.pull_request.draft;
}

// Content fingerprints of tracked files that differ from HEAD, so a check that rewrites a
// tracked file (e.g. `flutter test` refreshing a stale pubspec.lock) fails verify instead of hiding.
function trackedChanges(): Map<string, string> {
  const names = execFileSync("git", ["diff", "--name-only", "HEAD"], { encoding: "utf8" })
    .split("\n")
    .filter((name) => name !== "");
  return new Map(
    names.map((name) => [
      name,
      existsSync(name) ? createHash("sha256").update(readFileSync(name)).digest("hex") : "deleted",
    ]),
  );
}

function rewrittenFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (name) => before.get(name) !== after.get(name),
  );
}

assertNoPendingReviewFixes();
const before = trackedChanges();

interface Step {
  name: string;
  script: string;
  fix: string;
  filter?: string;
}

const STEPS: readonly Step[] = [
  { name: "format", script: "format:check", fix: "Run `pnpm format` to rewrite the files." },
  { name: "typecheck", script: "typecheck", fix: "Fix the type errors; never add @ts-ignore." },
  {
    name: "lint",
    script: "lint",
    fix: "Follow each rule's message; eslint-disable comments are banned.",
  },
  {
    name: "boundaries",
    script: "lint:boundaries",
    fix: "Import packages only through their entry points and allowed layers (packages/README.md).",
  },
  { name: "test", script: "test", fix: "Make the failing tests pass; do not skip or delete them." },
  {
    name: "flutter:format",
    script: "flutter:format:check",
    fix: "Run `pnpm flutter:format` to rewrite the Dart files.",
  },
  {
    name: "flutter:analyze",
    script: "flutter:analyze",
    fix: "Fix the Dart analyzer findings in apps/client.",
  },
  {
    name: "flutter:test",
    script: "flutter:test",
    fix: "Make the failing Flutter tests pass in apps/client.",
  },
  {
    name: "repo",
    script: "check:repo",
    fix: "Keep local-only config out of git and AGENTS.md short.",
  },
  ...(process.argv.includes("--web-e2e")
    ? [
        {
          name: "web:e2e",
          script: "test:web",
          filter: "@alfred/e2e",
          fix: "Fix the Flutter Web and daemon integration. Install Chromium with Playwright if missing.",
        },
      ]
    : []),
];

const failed: Step[] = [];

for (const step of STEPS) {
  const command = `pnpm -s ${step.filter === undefined ? "" : `--filter ${step.filter} `}run ${step.script}`;
  process.stdout.write(`\n▶ ${step.name} (${command})\n`);
  // One command string (not argv) so the shell resolves pnpm.cmd on Windows without DEP0190.
  const result = spawnSync(command, {
    stdio: "inherit",
    shell: true,
    env: step.name === "web:e2e" ? { ...process.env, ALFRED_E2E_REBUILD: "1" } : process.env,
  });
  if (result.status !== 0) failed.push(step);
}

const problems = failed.map((step) => `${step.name}: ${step.fix}`);

const rewritten = rewrittenFiles(before, trackedChanges());
if (rewritten.length > 0) {
  problems.push(
    `tree: the checks rewrote tracked files (${rewritten.join(", ")}). ` +
      "Commit the regenerated files if they are correct (e.g. a stale pubspec.lock), otherwise fix the check that writes them.",
  );
}

if (isDraftPullRequest()) {
  problems.push("draft: the pull request is a draft. Use gh pr ready to mark it ready for review.");
}

process.stdout.write("\n");
if (problems.length === 0) {
  process.stdout.write("✔ verify: all checks passed.\n");
} else {
  for (const problem of problems) process.stderr.write(`✖ ${problem}\n`);
  process.stderr.write(
    `verify failed (${String(failed.length)}/${String(STEPS.length)} checks, ${String(problems.length)} problems).\n`,
  );
  process.exitCode = 1;
}
