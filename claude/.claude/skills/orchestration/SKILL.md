---
name: orchestration
description: Run several changes at once, each in its own worktree and Herdr space with a chat tab whose agent takes it end to end (task-e2e), all under one space group. Use ONLY when the user asks to orchestrate multiple tasks or changes ("orchestrate these", "/orchestration"), or follows up on tasks this skill launched earlier in the session.
---

Split the request into tasks, give each one a worktree and a Herdr space with a chat tab, group the spaces, and hand each chat its task with instructions to take it e2e. Then stay available to follow up.

## Scope

Asking to orchestrate is the go-ahead for everything here: creating worktrees and branches, spaces, chat tabs, the space group, and sending each chat its task. The agents in the chats open the PRs; this skill doesn't. Never answer a chat's approvals or questions for the user, rename spaces, close spaces, or remove worktrees (the PRs outlive the session).

## 1. Tasks

- One task per change the user listed. Keep the user's words for each as written: the agent in the chat reads the code and works out the details, so don't expand it into a spec. Ask only when the split itself is unclear (is this one change or two?).
- A slug per task (`prompt-history`), and a short display name for the report.
- Group title: the one the user gave, else a short title for the batch. `space-group ls` first, to reuse an existing title on purpose rather than by accident.
- Note which tasks touch the same code. They still get their own worktree, but their prompts say so.

## 2. Base

- The repo is the one the session is in; its main checkout is the parent of `git rev-parse --path-format=absolute --git-common-dir`.
- Branch from the local default branch. `git fetch`, then if it's ahead of `origin/<default>`, ask whether to push it first: branching from it puts those commits in every PR until it's pushed, and branching from `origin` drops them. Uncommitted work in the main checkout doesn't reach the worktrees; say so if the tasks depend on it.
- Branch names follow the repo's convention, as `git branch -a` and recent PR heads (`gh pr list --state all --limit 10`) show it.

## 3. Launch

For each task:

```sh
git -C <repo> worktree add -b <branch> <repo>/.claude/worktrees/<slug> <base>
chat-tab new --folder <repo>/.claude/worktrees/<slug> --focus false   # -> space, tab
space-group add "<group title>" --space <space>
chat-tab send --tab <tab> --agent claude --mode auto - <<'EOF'
<prompt>
EOF
```

- Don't pass a space name: `chat-tab new` names the space after the repo, and the branch and the chat's title tell the spaces apart.
- `--agent claude`, because task-e2e is a Claude Code skill. `--mode auto` unless the user asked for another mode.
- `--focus false` shows each new tab only long enough for its view to start, then goes back to the user's tab.
- Every command prints JSON with `ok`. If one fails, stop and report what's already launched.

## 4. The prompt

```
Implement this e2e (task-e2e skill):

> <the task, in the user's words>

- You're already in your worktree, `<path>`, on branch `<branch>`: stay there. <base note, e.g. "The repo has no CI, so there's nothing to wait on there.">
- <N> sibling tasks run in parallel in their own worktrees: <names>. Keep your diff to your task. <overlap note: "X and Y also touch <area>, so keep changes there local and small.">
- Where the request leaves behaviour open, choose, and say what you chose in the PR description.
- <shared-resource constraints>
```

Shared-resource constraints are what breaks when several agents work on one machine at once. Look for them before sending and spell out each one that applies:

- Something runs live from the main checkout, so editing it there affects everyone. In `~/.dotfiles`, `~/.config/herdr-app` links to the main checkout, so the live Herdr mods (the chat mod included, which every chat runs on) must never be edited there. To try a mod change, copy the worktree's mod to `~/.config/herdr-app/mods/<mod>-<slug>`, rewrite its `mods/<mod>/` paths, open it in the task's own space, and delete the copy when done.
- Fixed ports, local databases, caches, or a dev environment that agents would fight over: give each task its own (a port per task, say) or say which task owns it.
- Commit and PR conventions the agent can't infer from the repo.

## 5. Report

A table: task, branch, worktree, space and tab ids. Then the base caveats (unpushed commits, no CI) and what the agents were told to avoid. Keep the launch details out (the setup worked or it didn't).

## Following up

- Status: `chat-tab ls` for the group's spaces, `chat-tab read --tab <id>` for one, `gh pr list --head <branch>` for its PR. Don't poll on your own. If the user wants to hear when the tasks finish, run one `chat-tab wait --tab <id>` per chat in the background.
- A `blocked` chat waits on the user: name it and what it's asking (`chat-tab read` shows `waiting_on`, and `--all` shows the turn), don't answer it.
- Pushback or a new instruction for one task: `chat-tab send --tab <id>` with it. It queues behind a running turn.
- To try a branch, use its worktree; never check it out in the main checkout.
