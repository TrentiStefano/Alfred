---
name: bugfix
description: Take one Alfred bug report or a list from diagnosis through regression tests to open pull requests. Use only when the Owner explicitly invokes this skill.
disable-model-invocation: true
---

# Bugfix

Use this workflow only when the Owner explicitly invokes `bugfix` with a report or list. That invocation authorizes filing or updating the relevant Alfred issues, creating branches, committing fixes, pushing those branches, and opening their PRs. Stop at open PRs. Follow the guarded-file and approval rules in `AGENTS.md`.

## Understand and track the reports

1. Read `AGENTS.md`, `GLOSSARY.md`, the affected ADRs, and `docs/agents/issue-tracker.md`. A bulleted or numbered list is one bug per item. Each report needs an observed symptom and an expected outcome. Bundle questions for unclear items and proceed with any independent reports that are clear.
2. Confirm the GitHub target is `TrentiStefano/Alfred`. Reuse an existing open issue for the same bug. For a new issue, use the labels in `docs/agents/triage-labels.md` and record the symptom, expected outcome, and reproduction steps or what remains to be reproduced.
3. Use body files for multiline GitHub issues, comments, and PRs. Keep personal data, real configuration, machine identifiers, and absolute local paths out of public artifacts. Refer to repository files by relative path.

## Diagnose and fix

1. Fetch `origin` and create an isolated worktree on a new branch from `origin/main`. Use the host agent's branch convention and install the locked workspace dependencies there. Run `flutter pub get` in `apps/client` when needed. Work through bugs sequentially. Group related fixes into a PR when reviewers can evaluate and revert them together. Give changes to the protocol, storage, security or guarded paths their own PR.
2. Follow `diagnosing-bugs`. Reproduce the symptom through the closest public interface that exposes it. For client bugs, use the existing Flutter tests or the harness in `tools/e2e`. When the cause is verified, record it on the issue using a public-safe description. Remove temporary probes.
3. Follow `tdd`. Show the regression test failing for the reported symptom, fix the root cause at the responsible layer, then rerun the test and the original repro. Keep one commit per bug so it can be reverted independently.
4. If the expected behavior is ambiguous, access for the repro is missing, or the fix requires an unresolved design decision, ask the Owner. For a batch, continue with independent bugs and report the blocked items. For reports awaiting clarification, use the `needs-info` label.

## Verify and open the PR

1. Run `pnpm verify` for each PR. Use `pnpm verify --web-e2e` when the fix affects the Web client and daemon integration. For Desktop launch or handshake behavior, also run `pnpm --filter @alfred/e2e test:desktop` on a supported host. Follow the repo's independent review procedure when applicable.
2. Use the `pr` skill to write the body. Include `Closes #<issue>` for each fixed issue, the root cause, and evidence from the failing and passing regression checks. Push the branch and open a PR against `main` only after verification passes. Flag guarded files for Owner approval.
3. Remove clean temporary worktrees created for the run, following the repository's review-fix procedure where applicable. Report issue and PR links, the root cause, regression evidence, and any blocked reports.
