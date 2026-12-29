# Saved Slack messages

## Goal
Keep a to-do list of Slack messages I reacted to with a bookmark emoji, so
"I'll get back to this" doesn't get lost.

## Data source & auth
- Slack Web API `reactions.list` (user token, `reactions:read`) returns the items I reacted to. Filter by emoji, then resolve channel names and permalinks (`chat.getPermalink`).
- The token is in the Keychain: `security find-generic-password -s herdr-dashboard-slack -w`.
- Fallback without a token: a `claude` job over the Slack MCP, but that's slower and costs money every 5 minutes, so prefer the API.

## Job
`kind: "command"`, `argv: ["jobs/slack-saved.sh"]`, `every: "5m"`, `timeout: "30s"`.

## Output schema
```json
[ { "channel": "#team-x", "author": "Ana", "text": "first 200 chars",
    "url": "https://…", "ts": "1735460000.000100", "saved_at": "ISO" } ]
```

## UI
- Rows are newest first, each showing the author, the channel, two lines of text and the age.
- Empty: "No saved messages".

## Actions
- Click a row to open its permalink.
- "Done" removes my bookmark reaction (`reactions.remove`). This needs `reactions:write`, so confirm the scope first. The row disappears on the next fetch, or optimistically right away.
- "Make task" adds a local task (see tasks.md) linking the permalink.

## Badge
None, or a dot when the newest item is less than 1 h old.

## Open questions
- Which emoji: `:bookmark:`, or a custom one?
- Is Slack's own "Save for later" enough instead? Its API is limited (`stars.list` is deprecated).
