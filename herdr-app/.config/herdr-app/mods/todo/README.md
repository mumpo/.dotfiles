# To do

Project tasks in the GitHub layout's right sidebar. The header button opens the
panel with list focus; the current project's list follows the focused terminal.
Worktrees share their main checkout's list. Remote spaces are unavailable in v1.

## Keyboard

`j/k` or arrows move between rows. Enter completes a task, imports a TODO.md
suggestion, or expands a section. `a` adds, `e` edits, `s` opens agent actions,
and `x` toggles completion. Press `d` twice within three seconds to delete.
Space selects tasks; `J/K` extends selection in the project view. Cmd/Ctrl-click
and Shift-click also select tasks. Bulk actions operate on those selections.

Escape cancels an input, agent menu, delete confirmation, or selection before
closing the sidebar. `?` opens contextual help. The footer uses the same keymap
as the handlers. Global Ctrl-h/j/k/l pane navigation is left to Herdr.

Inputs retain normal text editing. Enter saves; Tab accepts a due/project
suggestion; arrows move between suggestions. Use `@tomorrow`, `@fri 9am`,
`@in 2 hours`, `@next week morning`, or an explicit `@2027-03-04 14:30`.
`#project` targets another stored project's list when its folder name is unique.
Use the Project / All buttons to switch views; All includes every stored list.

## CLI and agents

Stow the `herdr-app`, `claude`, and `codex` packages into the home directory.
The CLI wrapper is `~/.local/bin/todo`, already on this repository's zsh PATH.
Python 3, Git, and jq are declared in the Brewfile. No runtime installer runs.

```sh
todo                          # numbered tasks with stable IDs
todo all                      # all stored projects
todo add "Fix login" --due "2027-03-04 14:30"
todo edit <id> "Fix login validation"
todo done <id>
todo undo <id>
todo rm <id>
todo clear                    # remove completed entries from the task list
todo log on                   # default: on
todo sync on                  # default: off
todo -p /path/to/project list
```

Use stable IDs in agent prompts; list numbers can change. Text is also accepted
by done/undo/edit/rm when it matches exactly one item. The wrapper can be replaced
with `python3 ~/.config/herdr-app/mods/todo/todo.py` and the same arguments.

Claude's prompt hook reads its supplied cwd and reminds it to track requests
when Log is on. The hook never creates a list. Claude and Codex instructions
cover adding, updating, and completing requests; plan-only work makes no task
file changes. Agent actions send selected open tasks to an existing conversation
or start an installed agent with explicit completion commands.

## Storage and synchronization

Lists live in `${XDG_DATA_HOME:-~/.local/share}/herdr-app/todos`, outside the
repository. Each file contains folder and Log/Sync comments followed by Markdown
checkboxes with stable ID, due, and completion metadata. Filenames include a
path hash to distinguish projects with similar names. Unknown document content
is retained. No Over9k data is migrated or modified.

Panel and CLI edits use the same Python helper, a per-project file lock, and
atomic replacements. Panel writes include the last observed revision; stale
edits fail visibly and reload rather than overwrite newer tasks. If saving
TODO.md fails after the task list was saved, the error says which part failed.

Sync controls automatic add/edit/delete/complete changes in the project's
TODO.md (also recognizes todo.md, Todo.md, TODO, TODO.txt, and docs/TODO.md).
It defaults off. Turning it on applies to future changes, without importing or
rewriting existing content. Task matching preserves headings, prose, code
fences, bullet styles, and line endings. Ambiguous duplicate matches fail.
Clear removes completed list entries while keeping repository history.

Unmatched open TODO.md items appear as suggestions. Import adds a task without
changing the file; explicitly deleting a suggestion removes its repository
line even while Sync is off, with the same two-step confirmation.

List-folder watches refresh CLI/agent edits promptly, with a 10-second fallback
also refreshing repository suggestions. Inputs and keyboard selection survive
background refreshes; stale selected IDs are discarded.

The helper's internal JSON interface is `-p <folder> --json snapshot` and
`-p <folder> --json apply '<request>'`. Requests contain `expected` (list revision),
`fileRevision` for suggestion actions, and `ops` with add/import/edit/done/undo/
toggle/delete/clear/option/drop-suggestion operations. Operations target IDs.

## Verification

```sh
python3 -B -m unittest discover -s herdr-app/.config/herdr-app/mods/todo -p '*_test.py'
bun test ./herdr-app/.config/herdr-app/mods/todo/navigation.test.js
herdr-app check herdr-app/.config/herdr-app/mods/todo
herdr-app check herdr-app/.config/herdr-app/mods/tabs-nums
```

Due-date parsing and suggestions in `dates.js` are adapted from
[herunan/herdr-over9k](https://github.com/herunan/herdr-over9k/tree/main/over9k-todo).
The upstream MIT license is preserved in LICENSE. Storage, keyboard behavior,
and panel integration are maintained here.
