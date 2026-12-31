---
name: task-e2e
description: Take an implemented task end to end — test it, open a draft PR, wait for green CI and put proof that it works in the PR description — then handle pushback on any of it. Use ONLY when the user asks for an "e2e" implementation ("do it e2e", "implement this e2e", "/task-e2e"), or pushes back on a PR this skill opened earlier in the session. Not for a plain "open a PR" or "test this".
---

Take the change to a draft PR with green CI and proof in its description, without stopping for the user in between. Then stay ready for pushback.

## Scope

Asking for e2e is the go-ahead for everything in this skill: commit, push, `--force-with-lease` on the task's branch, open and edit the draft PR, run the app, deploy to dev (within the limits below). Never merge, enable auto-merge, push to the default branch, or mark the PR ready for review.

If the change isn't implemented yet, implement it first: the smallest change that meets the goal. On the default branch, branch off it first.

## Invariant

The PR head, the CI run that went green and the proof are on the same commit. When a case is kept from an older commit, the proof says so and why it still holds. Every step below exists to restore this after a change, and the pushback table says which steps a change makes stale.

## Working files

`E2E_WORK=$HOME/.cache/proof-work/e2e/<repo>-<branch>` (`mkdir -p` once). It's inside `permissions.additionalDirectories`, so chrome-devtools `filePath` options work there. Use fixed names (`P<n>-<slug>.png`, `P<n>-<slug>.txt`, `body.md`, `pr-body-before.md`) and overwrite them; don't delete. Nothing from this skill goes into the repo.

## 1. Claims and cases

Take the acceptance criteria from the conversation, spec or ticket, not from the code: the proof has to check what was asked for, not what was built. Phrase each one as an observable claim ("POST /forms returns 201 with X", not "works").

Cases: one per criterion, at least one negative or edge case, and one "the obvious neighbour still works". Each has steps, an expected result and the evidence to capture (response, screenshot, command output, log line). Keep them in `$E2E_WORK/cases.md`.

## 2. Local checks and commit

1. Run the project's checks (lint, typecheck, tests for the touched areas), as the repo's `CLAUDE.md`/`AGENTS.md`, package scripts or Makefile define them. They must pass.
2. Review the diff against the base with the `code-review` skill at `high`. Fix every `important` finding; leave nits unless trivial. A finding that means rethinking the approach: stop and ask.
3. Run `mumpo:trim-comments`, then commit following the repo's convention.

## 3. Draft PR

Rebase onto the latest default branch and push with upstream. If the branch already has a PR, reuse it. Otherwise `gh pr create --draft`:

- Title: the repo's convention, as recent PR titles show it.
- Body: the repo's PR template (`.github/pull_request_template.md` or similar) if there is one, else a short summary plus a change list when there's more than one change. The Proof section comes later.

## 4. CI

`gh pr checks <n> --watch --fail-fast` in the background (long timeout), so the user can interrupt at any time. On failure read only the failing part: `gh run view <run-id> --log-failed | tail -n 200`, never whole logs.

- Caused by the change (lint, an assertion, a snapshot): fix it, run that check locally, commit, push, watch again.
- Flaky or infrastructure (timeout, runner died, unrelated test): `gh run rerun <run-id> --failed` once. Same failure again: stop and ask.
- Anything bigger: stop and ask, with the failing lines and your diagnosis.

## 5. Environment: the highest level available

**Dev deploy** when you know how: the repo's `CLAUDE.md`/`AGENTS.md`, its README/docs, a deploy skill in this session, or deploy tooling that leaves no doubt. Never guess a deploy.

- Deploy CI's image for the head SHA (so after CI is green); don't build locally.
- Wait until it's healthy, then confirm the env runs the change with something only the new code does. The tag alone isn't proof.
- If the deploy runs migrations or touches an environment others share, ask first.

**Local** otherwise: run the app as the `run` skill does (dev server, CLI, TUI, a browser through chrome-devtools for UI). Local proof can run while CI is still going.

The PR says which one was used.

## 6. Run the proof

Run every case exactly as written; save evidence to `$E2E_WORK` as `P<n>-<slug>.<ext>`.

- Screenshots: chrome-devtools `take_screenshot` with `filePath` in `$E2E_WORK`. If it refuses the path, take it inline and `cp` the saved file from the session's `tool-results/` right away.
- Redact tokens and cookies. Don't call `get_network_request` on authenticated requests (it prints every header); use `list_network_requests` for URLs and statuses.
- A case fails because of the change: that's a code change (row 1 of the pushback table). The evidence stays as the bug report.
- A case can't be run (data, access): it's "not covered", with the reason. Never mark it passed.

## 7. Proof in the PR description

1. `gh pr view <n> --json body -q .body > $E2E_WORK/pr-body-before.md`, and build `body.md` from it. Replace (or append) only the `## ✅ Proof` section:

   ~~~
   ## ✅ Proof

   Proven at `<sha>` on <dev (<url>) | local>. CI green at `<sha>`.

   | Case | Claim | Result |
   | - | - | - |
   | P1 | <claim> | ✅ |

   <details><summary>P1: <claim></summary>

   Steps: <what was run>

   ![P1: <claim>](./P1-<slug>.png)

   ```
   <trimmed output>
   ```

   </details>
   ~~~

   A case kept from an older commit gets `(at <sha>: <why the later diff can't affect it>)` in its Result cell.

2. From `$E2E_WORK`, in one call: `gh pr edit <n> -R <owner>/<repo> --body-file body.md --attach ./P1-<slug>.png …`. `--attach` uploads each file and rewrites its local reference to a `user-attachments` URL. The Markdown path must match the attached path exactly. A file attached but not referenced gets appended at the end of the body.
3. Read the body back and check three things: every image is a `user-attachments` URL with no local path left, a `diff` against `pr-body-before.md` touches only the Proof section, and there are no tokens or cookies. Later edits start from the body read back from GitHub, not from `body.md`.

## 8. Gate and handoff

Check on GitHub: the PR is draft, the checks are green, and head SHA = green CI SHA = proven SHA (or older cases are explained). Then report: the PR link, the head SHA, the env, the cases with their results, what isn't covered and why, and anything a reviewer should look at. Stop there.

## Pushback

The user can push back at any point, mid-flow or after the handoff. Sort each piece of feedback, work out what it makes stale, and redo from the earliest stale step onwards. Everything after that step runs again, nothing before it:

| Pushback | Code + local checks | Push + CI | Proof |
| - | - | - | - |
| Bug, approach change, review comment, failed case | fix, rerun the touched checks, review the new diff, commit | push, watch until green | dev: redeploy, re-run every case. Local: re-run the cases whose code path `git diff <proven sha>..HEAD` touches; if unsure, re-run it |
| New or changed criterion, "also show X" | only if the code must change (then row 1) | only with code | add or replace the case in `cases.md`, run it, update the section |
| How the proof looks (crop, collapse, reorder, less output) | – | – | re-render from the existing evidence, edit the PR |
| PR title or summary | – | – | edit only that part, then check the diff of the body |
| Base moved, conflicts | rebase, rerun checks | push, watch until green | like row 1: base changes are code changes |

- Pushback mid-flow: stop the background CI watch, apply it, and resume from the earliest stale step.
- If the PR is no longer draft and the pushback needs code changes, run `gh pr ready --undo` while you iterate and say so. Don't mark it ready again unless asked.
- End every round with the gate and handoff (step 8), saying what was redone and what was kept.
