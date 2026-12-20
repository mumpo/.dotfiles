---
name: task-prove
description: The deploy → proof → ready part of the task state machine. Use when `~/.claude/bin/task show` reports deploy, proof_plan, proof_run or ready, or the Stop hook says so.
---

The task folder is `$(~/.claude/bin/task path)`. Everything this phase produces goes there, never into the repo.

## deploy (autonomous)

1. Find how this project deploys to dev, in this order: the repo's `CLAUDE.md`/`AGENTS.md`, its `README`/`docs`, its deploy tooling (Makefile targets, helm charts, CI workflows that publish images). If none of them makes it unambiguous, **don't guess**: `~/.claude/bin/task block "no deploy instructions for <repo>"` and ask the user. A wrong guess can break a shared environment.
2. Get the image that CI built for the PR's head commit (`gh pr view --json headRefOid` plus the workflow's published tag). Don't build it locally.
3. Deploy it and wait for it to be healthy (rollout status, health endpoint).
4. Write `deploy.md` in the task folder: image and tag, environment, URL, revision, health check output.
5. `~/.claude/bin/task state proof_plan`.

A failure caused by the change (crash loop, failing migration): write `deploy-failure.md` and `~/.claude/bin/task state implement --note "deploy: <one line>"`. An infrastructure failure (no access, quota, environment down): block.

## proof_plan (gated)

Write `cases.md` from the **spec's acceptance criteria** (`spec.md`), not from the code. The proof has to check what was asked for, not what was built. For each case:

```
### P<n>: <claim, as the user would phrase it>
- Steps: exact requests or UI actions against the dev environment
- Expected: the observable result
- Evidence: what will be captured (response body, screenshot, log line, query result)
```

Cover every acceptance criterion, plus at least one negative or edge case, plus "nothing else broke" for the obvious neighbour. Show the cases to the user and stop. When they explicitly approve (possibly after edits), run `~/.claude/bin/task approve`.

## proof_run (autonomous)

Run every case exactly as written. Save evidence as `evidence/P<n>-<slug>.<ext>`: raw responses, screenshots (chrome-devtools MCP when there's a UI), command output. Then write `evidence/summary.md` with one line per case: pass/fail and its file.

- All pass: `~/.claude/bin/task state ready`.
- A case fails because of the change: `~/.claude/bin/task state implement --note "P<n>: <what happened>"`. The evidence stays as the bug report.
- A case can't be run (data missing, access): block. Don't mark it passed.

## ready (gated)

Give the user one message with: the PR link, the deploy (`deploy.md`), the cases with pass/fail and links to the evidence files, and anything worth a reviewer's attention. Mark the PR ready for review only if the user asks. When they say it's merged, run `~/.claude/bin/task approve`.
