# CLAUDE.md

- I'm an expert, treat me as such.
- Always respect my formatting preferences
- Don't delete a comment that's already in the code - it's there for a reason
- If you add comments for reasoning and/or debugging, remove them after completing the task
- In JS/TS projects, use `yarn` instead of `npm`
- Edit files with the Edit tool (Read the region first), not `python3`/`sed` heredocs through Bash; keep shell scripts for edits Edit can't do (mass rewrites)
- Keep `git commit` and `git push` as separate, plain Bash calls: don't chain them with file edits or checks
- To show me a diff in Herdr's Review tab, run `review-open [-C <dir>] [<base> [<head>]]` (base defaults to the default branch, head to the working tree)
- To show me a markdown file (a plan, notes, docs), open it in Herdr's Markdown tab with `md-open <file>[:<line>]`, not nvim; `md-open` alone opens the folder's file navigator
- Herdr's Spaces sidebar groups spaces under titled headers. Only touch groups when I ask you to; never group spaces on your own initiative. Use the `space-group` CLI (it prints JSON with `ok`; without `--space <id>` it acts on your own space; space ids: `herdr-app ls`):
  - `space-group ls`: groups and their spaces, in sidebar order
  - `space-group add "<title>" [--space <id>]`: put a space in that group, made where the space is if missing (titles match ignoring case, so an existing title joins it)
  - `space-group rm [--space <id>]`: take a space out of its group
  - `space-group rename "<title>" "<new title>"`, `space-group dissolve "<title>"` (ungroups all its spaces, keeping them)
- Worktree spaces: when I ask for a space per task or branch, make the worktree at `<repo>/.claude/worktrees/<slug>` on a branch named by the repo's convention (`git worktree add -b <branch> <path> <base>`), then open a space in it. Never name spaces: they show their repo's name (`.dotfiles`), and the branch and the chat or tab title say what each one is doing. A terminal space: `herdr-app do space.new --folder <worktree> [--argv '["claude"]'] [--focus false]`, without `--name`
- Chat tabs (Claude Code or Codex in Herdr's chat mod): use the `chat-tab` CLI (it prints JSON with `ok`; tab ids: `chat-tab ls` or `herdr-app ls`):
  - `chat-tab new --folder <dir> [--focus false]`: a new space in that folder, named after its repo, with one chat tab; `--space <id>` adds a chat tab to an existing space instead. Prints `space` and `tab`
  - `chat-tab send --tab <id> [--agent claude|codex] [--mode ask|edits|auto|plan|full] <text | ->`: send a message as a turn, queued behind a running one (`-` reads stdin; `--agent` only applies before the chat's first message). Never send through `mods/chat/bridge.py` directly: the open view won't show it
  - `chat-tab read --tab <id> [--all]`: title, agent, status (`working`, `blocked`, `idle`) and the last reply; `chat-tab wait --tab <id> [--timeout <s>]` returns once the turn ends or needs me; `chat-tab ls [--space <id>]`
  - A `blocked` chat is waiting on me (an approval or a question): tell me, don't answer it for me

## Tooling for shell interactions 
Is it about finding FILES? use 'fd' 
Is it about finding TEXT/strings? use 'rg' 
Is it about finding CODE STRUCTURE? use 'ast-grep'
Is it about interacting with JSON? use 'jq'

@RTK.md
