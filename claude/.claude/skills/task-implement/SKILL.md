---
name: task-implement
description: Run a piece of work through the task state machine (~/.claude/bin/task). Use when the user starts a task in a worktree ("start a task for…", "let's work on TU-1234"), when a task is in the spec or implement state, or when the user says the work is ready to ship.
---

The task CLI is `~/.claude/bin/task`. It owns the state: never edit `task.json` by hand. Each command prints the state it lands in and what to do next. Follow that output.

## Starting

1. Make sure you are in the task's worktree, on its branch. If the user asked for a worktree, create it first.
2. `~/.claude/bin/task new "<one-line title>"`. It starts in `spec`. Use `--state implement` only if the user already gave a full spec and said to go ahead.
3. `~/.claude/bin/task show` tells you, at any time, which task this folder belongs to and what's next.

## spec (gated)

Settle the spec with the user: the goal, scope, what's explicitly out of scope, and acceptance criteria. Acceptance criteria are what proof cases will be written from later, so make them observable ("POST /forms returns 201 with X"), not vague ("works").

Save the agreed spec to `$(~/.claude/bin/task path)/spec.md`. When the user explicitly approves it ("approved", "go", "lgtm"), run `~/.claude/bin/task approve`. Silence, or "sounds good, but…", is not approval.

## implement (interactive)

Normal work with the user: implement, run the project's checks, iterate on their feedback. Stopping between turns is expected here.

When the user says it's ready to ship ("ship it", "open the PR", "go"), run `~/.claude/bin/task state review` and carry on with the `task-ship` skill. From then on the Stop hook keeps the session going through review, PR and CI on its own.

## Coming back to implement

Later states send the work back here with `~/.claude/bin/task state implement --note "<why>"` (CI failure, deploy failure, failed proof). Read the note and any report in the task folder, fix it, tell the user what changed, and wait for their go before `state review` again, unless the fix is mechanical and the user said earlier to continue on their own.

## Rules

- Only `task approve` leaves a gated state (`spec`, `proof_plan`, `ready`), and only after the user's explicit approval in this conversation.
- When you're stuck in an autonomous state on something only the user can resolve (missing access, an ambiguous product decision), run `~/.claude/bin/task block "<why>"` and tell them. Don't loop.
