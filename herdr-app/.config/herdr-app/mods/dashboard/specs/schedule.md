# Today's schedule

## Goal
Show today's meetings at a glance, with what's next and a one-click way to
prepare each one: the agenda, the linked docs, the people, and the open threads with them.

## Data source & auth
Decide one of these:
- **Calendar API** from a script (deterministic, cheap, every 15 m). This needs a Google OAuth client and a refresh token in the Keychain, or `gcalcli` (not installed).
- **Calendar MCP** through a `claude` job (no setup, but each refresh is an LLM call). If so, refresh `at` a few slots (08:30, 12:00, 15:00) rather than `every`.

## Job
- API: `kind: "command"`, `argv: ["jobs/schedule.sh"]`, `every: "15m"`.
- MCP: `kind: "claude"`, `at: ["08:30", "12:00", "15:00"]`, `days: "weekdays"`, `model: "haiku"`.

## Output schema
```json
[ { "id": "…", "title": "…", "start": "ISO", "end": "ISO", "location": "…",
    "meet_url": "https://meet.google.com/…", "attendees": ["ana@…"],
    "description": "first 500 chars", "docs": ["https://docs.google.com/…"],
    "response": "accepted|tentative|needsAction" } ]
```

## UI
- A timeline of today. Past events are dimmed. The current or next event is highlighted with a countdown ("in 12m"), which only needs a 1-minute re-render while that widget is visible.
- Unanswered invites show a dot.

## Actions
- "Join" runs `openUrl(meet_url)`.
- "Prepare" runs `startAgent` in a notes space with a prompt built from the event: the title, attendees, description and docs. The agent drafts an agenda, pulls the linked docs and recent Slack threads with the attendees, and writes `~/notes/meetings/<date>-<slug>.md`, which then opens in the markdown mod.
- Later: auto-prepare meetings marked important 30 minutes before.

## Badge
A dot when a meeting starts within 10 minutes.

## Open questions
- API or MCP (above)?
- Where do meeting notes live?
- `startAgent` passes the prompt as `tab.new {argv: ["claude"], task}`. Is a chat-mod tab preferred instead? That needs `props.prompt` in `mods/chat`.
