# Tasks

## Goal
Keep one task list for the day: my Jira issues plus quick local tasks
("reply to Ana", "check the deploy"), so I can capture and tick things off
without leaving Herdr.

## Data source & auth
- **Jira**: REST `/rest/api/3/search?jql=assignee = currentUser() AND statusCategory != Done ORDER BY priority, updated`, with an API token and email from the Keychain (`herdr-dashboard-jira`). Alternatively `acli` (not installed).
- **Local**: `state/dashboard/tasks.json` through `kit/store.js` (`readDoc` / `updateDoc`, compare-and-swap):
  `[{ id, title, done, created_at, done_at, link?, jira? }]`.

## Job
`kind: "command"`, `argv: ["jobs/tasks-jira.sh"]`, `every: "10m"`, `timeout: "30s"`. Local tasks aren't a job: the widget reads and writes the store directly and re-renders when `state/dashboard/` changes.

## Output schema (Jira job)
```json
[ { "key": "TU-1234", "title": "…", "status": "In Progress", "priority": "High",
    "url": "https://…/browse/TU-1234", "updated_at": "ISO", "sprint": "…" } ]
```

## UI
- Two groups: "Today" (local tasks plus the Jira issues I starred for today) and "Jira" (everything else, collapsed by status).
- An input row at the top adds a local task (`InputState` + `Input`, Enter to add).
- A checkbox completes a local task. Done tasks fade out at the end of the day.
- Jira rows show the key, title, status pill and priority.

## Actions
- Click a Jira row: `openUrl`, or `startAgent` "start TU-1234" in its repo. This fits the existing `task-implement` flow in `~/.claude/bin/task`.
- "Star for today" pins a Jira issue to Today (kept locally).
- Later: transition Jira status from the row.

## Badge
None. Optionally, the count of Today items not done.

## Open questions
- Jira site URL and project filters?
- Should local tasks sync anywhere (Jira personal tasks, Notion), or stay local?
- How is "Today" rolled over: do unfinished local tasks carry over automatically?
