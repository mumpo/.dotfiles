# Slack digest

## Goal
Read the morning's (and the afternoon's) unread Slack in one place. Every
thread is summarised in one line and ranked by how much it needs me, so I
read the important ones first and skip the rest.

## Data source & auth
- Slack MCP through `claude -p`. Check that the connector is reachable headless, and pass `args: ["--allowedTools", "mcp__<slack>__*"]`.
- Fallback, if MCP is too slow or flaky: a script pulls unread messages with a user token from the Keychain (`conversations.list` + `conversations.history` since last read, `search.messages` for mentions) and pipes them to `claude -p` for ranking only.

## Job
- `kind: "claude"`, `at: ["09:00", "13:00"]`, `days: "weekdays"`, `timeout: "15m"`, `model: "sonnet"`.
- Window: messages since the previous successful run (pass `fetched_at` into the prompt), capped at 24 h, and at 72 h after a weekend.

## Output schema
```json
{ "window": { "from": "ISO", "to": "ISO" },
  "items": [ { "channel": "#team-x", "kind": "dm|mention|thread|channel",
               "url": "https://…slack.com/archives/…", "summary": "≤ 20 words",
               "importance": 1, "why": "asked you directly to approve the rollout",
               "people": ["Ana"], "latest_at": "ISO" } ],
  "skipped": 42 }
```
`importance` runs from 1 to 5, and 5 means "act now".

## UI
- Rows are sorted by importance, then recency. Each row has an importance pip, the channel, the summary, and `why` in dim text.
- Rows of importance 4–5 are always shown. Importance 1–2 folds under "N more".
- Empty: "Nothing new since 09:00".

## Actions
- Click a row to open its permalink (`openUrl`, which opens the Slack app).
- "Draft a reply" runs `startAgent` with the thread URL.
- Dismiss a row: kept in `kit/store.js` (`slack-digest-dismissed`) until the next run.

## Badge
The count of importance ≥ 4 items.

## Open questions
- Defining "importance": DMs and @mentions are high by default. Which channels do I own? Which keywords matter (incident, release, my services)? Keep the rules in the prompt file so they're easy to tune.
- Channels to always skip, such as bots and #random.
- Does a manual ⟳ re-run the full window or only what's new since the last run?
