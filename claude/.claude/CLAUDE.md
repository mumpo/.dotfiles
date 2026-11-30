# CLAUDE.md

- I'm an expert, treat me as such.
- Always respect my formatting preferences
- Don't delete a comment that's already in the code - it's there for a reason
- If you add comments for reasoning and/or debugging, remove them after completing the task
- In JS/TS projects, use `yarn` instead of `npm`

## Tooling for shell interactions 
Is it about finding FILES? use 'fd' 
Is it about finding TEXT/strings? use 'rg' 
Is it about finding CODE STRUCTURE? use 'ast-grep'
Is it about interacting with JSON? use 'jq'

## Project to-do lists (Herdr)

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

## Plans and long documents
Inside Herdr (`$HC_TERMINAL_ID` is set), Markdown can be shown in its Markdown panel with
`~/.config/herdr-app/mods/markdown/md-open`. Plans are hard to read in the terminal, so use it:

- The content is already a file (the user asks to open it in the Markdown viewer, or you just wrote one
  in the project): `md-open <path>`. It opens the file where it is; never copy it anywhere.
- There is no file yet, and you are presenting a plan, spec, review or other long structured text (including
  before ExitPlanMode), or the user asks you to write what you produce as Markdown: write it to a
  temporary file, never into the project:

      ~/.config/herdr-app/mods/markdown/md-open - <short-name> <<'EOF'
      # Plan: ...
      EOF

  It lands in `/tmp/herdr-plans/<short-name>.md` and opens. Re-run with the same name to update it.

Then keep the chat message to a short summary and a pointer to the panel instead of repeating the content.

@RTK.md
