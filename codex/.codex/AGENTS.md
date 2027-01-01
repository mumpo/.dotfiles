# Showing files (Herdr)

To show the user a markdown file (a plan, notes, docs), open it in Herdr's
Markdown tab with `md-open <file>[:<line>]`, not nvim. `md-open` alone opens
the folder's file navigator.

# Space groups (Herdr)

Herdr's Spaces sidebar groups spaces under titled headers. Only touch groups
when the user asks you to; never group spaces on your own initiative. Use the
`space-group` CLI. Every command prints JSON with `ok` (and `error` when it
fails). Without `--space <id>` it acts on your own space; `herdr-app ls` lists
space ids.

- `space-group ls`: groups and their spaces, in sidebar order.
- `space-group add "<title>" [--space <id>]`: put a space in that group, made
  where the space is if missing. Titles match ignoring case, so an existing
  title joins that group.
- `space-group rm [--space <id>]`: take a space out of its group.
- `space-group rename "<title>" "<new title>"`: rename a group.
- `space-group dissolve "<title>"`: ungroup all its spaces, keeping them.

# Worktree spaces (Herdr)

When the user asks for a space per task or branch, make the worktree at
`<repo>/.claude/worktrees/<slug>` on a branch named by the repo's convention
(`git worktree add -b <branch> <path> <base>`), then open a space in it.
Never name spaces: they show their repo's name (`.dotfiles`), and the branch
and the chat or tab title say what each one is doing. For a terminal space,
run `herdr-app do space.new --folder <worktree> [--argv '["codex"]'] [--focus false]`
without `--name`; for a chat space, use `chat-tab new` (below).

# Chat tabs (Herdr)

Herdr's chat mod runs Claude Code or Codex in a tab. Open and talk to chat
tabs with the `chat-tab` CLI. Every command prints JSON with `ok` (and
`error` when it fails). `chat-tab ls` or `herdr-app ls` lists tab ids.

- `chat-tab new --folder <dir> [--focus false]`: a new space in that folder,
  named after its repo, with one chat tab. `--space <id>` adds a chat tab to
  an existing space instead. Prints `space` and `tab`.
- `chat-tab send --tab <id> [--agent claude|codex] [--mode ask|edits|auto|plan|full] <text | ->`:
  send a message as a turn, queued behind a running one. `-` reads stdin;
  `--agent` only applies before the chat's first message. Never send through
  `mods/chat/bridge.py` directly: the open view won't show it.
- `chat-tab read --tab <id> [--all]`: title, agent, status (`working`,
  `blocked`, `idle`) and the last reply.
- `chat-tab wait --tab <id> [--timeout <s>]`: returns once the turn ends or
  needs the user.
- `chat-tab ls [--space <id>]`: chat tabs with their space, title and status.

A `blocked` chat is waiting on the user (an approval or a question): tell
them, don't answer it for them.
