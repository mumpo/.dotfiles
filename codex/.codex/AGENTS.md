# Project to-do lists (Herdr)

Use `todo` from the project's folder to maintain the tasks shown in Herdr's
To do panel. `todo log` reports whether request tracking is enabled (on by
default). When enabled, list tasks first and add actionable user requests as
you receive them, including mid-task changes. Reuse matching items and any
task IDs supplied in a dispatch prompt; avoid duplicates. Update changed
requests with `todo edit <id> <text>` and remove dropped requests with
`todo rm <id>`. Add explicit reminders and unfinished follow-up work too.

`todo add <text>` adds a task; `todo done <id>` completes it after implementation
and verification. Leave partial work open. `todo all` shows every project.
Prefer stable IDs over list numbers, which can change. `todo -p <folder>`
selects a project explicitly; worktrees share their main checkout's list.
`todo log on|off` controls tracking per project. `todo sync on|off` controls
automatic writes to the repository's TODO.md (off by default).

Keep tasks concise and do not modify task files during plan-only work. If
`todo` is unavailable, use `python3 ~/.config/herdr-app/mods/todo/todo.py`
with the same arguments when that file exists; otherwise continue the task.

# Showing files (Herdr)

To show the user a markdown file (a plan, notes, docs), open it in Herdr's
Markdown tab with `md-open <file>[:<line>]`, not nvim. `md-open` alone opens
the folder's file navigator.
