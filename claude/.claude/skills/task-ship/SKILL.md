---
name: task-ship
description: The autonomous review → draft PR → CI part of the task state machine. Use when `~/.claude/bin/task show` reports review, pr_draft or ci, or the Stop hook says so.
---

These states run without the user. The Stop hook keeps you going until you advance (`~/.claude/bin/task state <next>`), go back (`~/.claude/bin/task state implement --note "<why>"`), or block (`~/.claude/bin/task block "<why>"`). Get the base branch and PR from `~/.claude/bin/task show`.

## review

1. Review the full diff against the base branch with the `code-review` skill at `high`. Fix every `important` finding. Leave `nit`s unless they're trivial.
2. Run the `simplify` skill on the result.
3. Run the project's checks (lint, typecheck, tests for the touched areas). They must pass.
4. Commit with a message that follows the repo's convention.
5. `~/.claude/bin/task state pr_draft`.

If a finding means rethinking the approach rather than a local fix, `~/.claude/bin/task state implement --note "<finding>"` and stop for the user.

## pr_draft

1. Push the branch, setting its upstream.
2. Open a **draft** PR against the task's base branch with the `pr-creator` agent. Tell it the base branch if that isn't `main`.
3. `~/.claude/bin/task state ci`. That checks that the PR exists and records it.

## ci

1. `gh pr checks <branch> --watch --fail-fast` (run it with a long timeout).
2. All green: `~/.claude/bin/task state deploy`. The CLI checks again and refuses if anything is pending or failing.
3. Something failed: read only the failing part (`gh run view <run-id> --log-failed | tail -n 200`). Never dump whole logs into the conversation.
   - Small and clearly caused by this change (lint, a test assertion, a snapshot): fix it, run that check locally, commit, push, and watch again. You stay in `ci`.
   - Flaky or infrastructure (timeout, runner died, unrelated test): rerun once (`gh run rerun <run-id> --failed`). If it fails again the same way, block.
   - Anything bigger: write the diagnosis to `$(~/.claude/bin/task path)/ci-failure.md` (what failed, the relevant log lines, your hypothesis) and `~/.claude/bin/task state implement --note "CI: <one line>"`.
