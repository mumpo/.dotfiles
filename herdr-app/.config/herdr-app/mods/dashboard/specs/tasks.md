# Tasks

## Goal
Keep one task list for the day: my Jira issues plus quick local tasks
("reply to Ana", "check the deploy"), so I can capture and tick things off
without leaving Herdr.

## Status
- **Built** (`widgets/tasks.js`, `kit/todos.js`): local todos. You can add them, complete them, reorder them, schedule them for another day and delete them.
- **Next**: Jira (the job, the "Jira" group, starring an issue for today).

## Data source & auth
- **Jira** (next): REST `/rest/api/3/search?jql=assignee = currentUser() AND statusCategory != Done ORDER BY priority, updated`, with an API token and email from the Keychain (`herdr-dashboard-jira`). Alternatively `acli` (not installed).
- **Local**: `state/dashboard/todos.json` through `kit/store.js` (`readDoc` / `updateDoc`, compare-and-swap):
  `{ items: [{ id, title, date: "YYYY-MM-DD", done, created_at, done_at, notes? }] }`. The array order is the display order.
  The file is named `todos`, not `tasks`, so the Jira job's cache (`tasks.json`) can't collide with it. Items done more than 30 days ago are pruned on write.

## Job
Local tasks aren't a job: the widget is a `view` that reads and writes the store directly and re-renders when `todos.json` changes.
Jira (next): `kind: "command"`, `argv: ["jobs/tasks-jira.sh"]`, `every: "10m"`, `timeout: "30s"`, on the same widget.

## Output schema (Jira job)
```json
[ { "key": "TU-1234", "title": "…", "status": "In Progress", "priority": "High",
    "url": "https://…/browse/TU-1234", "updated_at": "ISO", "sprint": "…" } ]
```

## UI
- **Today**: open tasks due today or earlier, then the ones done today (faded and struck through).
  - Unfinished tasks from past days roll into Today silently.
  - Tasks done on an earlier day are hidden.
- **Upcoming**: tasks scheduled later, by date, each with a chip ("Tomorrow", "Mon 4 Jan").
- An input row at the top adds a task to Today (Enter).
- Each row has a grip, a checkbox and the title. On hover or selection it also shows schedule (calendar popover: Today, Tomorrow, Next Monday, or a day in the month grid) and delete.
- Clicking a row opens the task as a **page** that replaces the whole widget, laid out like a Notion database item:
  - A top bar with "‹ Tasks" (back, on press; Esc too) and a "⋯" menu holding "Delete task".
  - A large editable title (Enter saves and moves to the notes).
  - Properties as label/value rows:
    - Date: opens the schedule popover.
    - Status: a "To do" / "Done" pill that toggles.
    - Created, and Completed once it is done.
  - A divider, then the notes in the Markdown tab's editor (`editor/`, a copy of `mods/markdown/editor/` made by `mods/markdown/sync-editor.sh`):
    - Rendered as it reads, with vim's modes. A click types there (Insert), Esc goes to Normal, and a second Esc leaves the notes.
    - "/" opens a block menu: Text, Heading 1–3, Bulleted, Numbered and To-do lists, Quote, Code, Divider, Table.
    - Typed markup at a line's start (`#` `##` `###` `-` `1.` `[]` `>` ` ``` ` `---`) stays as typed until the space turns the line into that block.
    - An empty heading shows its name faded ("Heading 1"), as Notion does.
  - Notes are saved a second after typing stops, and on leaving Insert.
  - Rows with notes show a small notes icon.
- Reorder by dragging the grip, or with alt+↑/↓.
  - Moves stay within the group, and open tasks stay above done ones.
  - Moving a task in Upcoming gives it its new neighbour's date.
- Keyboard first: a **focus ring** (an accent border, always shown) marks the control the keys act on (`kit/ring.js`). A click moves it to what was clicked.
  - Tab / shift-Tab go between areas, j/k (↑/↓) between items, and h/l (←/→) between an item's controls. Enter or space activate the ringed control.
  - The list:
    - Areas: the add input, Today, Upcoming. j/k run through the input and every row.
    - A row's controls: checkbox, title (rings the whole row; opens the page), schedule, delete. Escape brings the ring back to the title.
    - Shortcuts: alt+↑/↓ move, x toggles, s schedules, backspace deletes, o opens the page, e opens it in the title, n or / go to the add input.
    - In the add input, Tab leaves it for the next area and Escape leaves it.
  - A page:
    - Areas: the bar (back, ⋯), the title, the properties (Date, Status), the notes. j/k run through all of them, h/l along the bar.
    - h past the first control, Escape or backspace go back to the list.
    - Shortcuts: x toggles, s schedules, e edits the title, i goes into the notes.
    - In the title, Escape or Tab leave it. In the notes, Escape goes to Normal and again leaves them (cmd+Enter leaves at once). Tab in Normal leaves them for the next area; in Insert it indents. `?` in Normal lists the editor's keys.
  - The schedule calendar: Tab between the quick picks and the month, j/k through the picks, h/l a day and j/k a week in the month (the month follows; not before today), Enter or space pick, Escape closes.
  - The ⋯ menu: Enter or space run its entry, Escape closes.
- Next, for Jira: a "Jira" group (everything else, collapsed by status). Jira rows show the key, title, status pill and priority.

## Actions
- Next: click a Jira row to `openUrl`, or `startAgent` "start TU-1234" in its repo. This fits the existing `task-implement` flow in `~/.claude/bin/task`.
- Next: "Star for today" pins a Jira issue to Today (kept locally).
- Later: transition Jira status from the row.

## Badge
None. Optionally, the count of Today items not done.

## Open questions
- Jira site URL and project filters?
- Should local tasks sync anywhere (Jira personal tasks, Notion), or stay local?
