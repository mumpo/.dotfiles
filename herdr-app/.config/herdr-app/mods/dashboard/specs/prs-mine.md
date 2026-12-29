# My open PRs

## Goal
Know what's blocking my own PRs: failing CI, changes requested, conflicts, or
just sitting too long, so I can push each one forward.

## Data source & auth
- `gh search prs --author=@me --state=open --json number,title,url,repository,updatedAt,isDraft`.
- Then, per PR, `gh pr view --json mergeable,mergeStateStatus,reviewDecision,statusCheckRollup` (the same fields as `mods/pr/main.js:159`).
- Or one GraphQL query for all of them to stay inside rate limits.

## Job
`kind: "command"`, `argv: ["jobs/prs-mine.sh"]`, `every: "5m"`, `timeout: "90s"`.

## Output schema
```json
[ { "repo": "org/name", "number": 45, "title": "…", "url": "…", "draft": false,
    "updated_at": "ISO", "review": "APPROVED|CHANGES_REQUESTED|REVIEW_REQUIRED|null",
    "checks": "pass|fail|pending|none", "mergeable": "MERGEABLE|CONFLICTING|UNKNOWN",
    "behind": true, "stale_days": 6 } ]
```

## UI
- Rows show `repo#number`, the title, and status icons from `mods/pr/*.svg` (checks, review, conflict).
- An "outdated" chip shows when `behind` or `stale_days > 5`.
- Sort order: needs action (fail, changes requested, conflict), then waiting, then ready to merge.

## Actions
- Click a row: `openInSpace` with the `pr` mod in the repo's space, or `openUrl`.
- "Fix CI" runs `startAgent` in the repo folder with the failing check's name and URL.

## Badge
The count of PRs that need action (failing, changes requested, conflicting).

## Open questions
- How is "outdated" defined: behind the base branch, no activity for N days, or both?
- Include drafts, or not?
