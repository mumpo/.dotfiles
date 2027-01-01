# PRs that need my review

> **Folded into Needs your attention** (`specs/attention.md`): PRs to review are
> cards there, next to todos, not a widget of their own. This spec is kept for
> its original intent.

## Goal
See every PR waiting on me, and the ones I reviewed that have changed since,
so nothing blocks a teammate because I missed a notification.

## Data source & auth
`gh` (already authenticated):
- `gh search prs --review-requested=@me --state=open --json number,title,url,repository,author,updatedAt,isDraft`
- Re-review: `gh search prs --reviewed-by=@me --state=open`. Keep the ones whose `updatedAt` is after my latest review (`gh api graphql` reviews by me). This is "reviewed by me, and since fixed" from TODO.md.

## Job
`kind: "command"`, `argv: ["jobs/prs-review.sh"]`, `every: "5m"`, `timeout: "60s"`.

## Output schema
```json
{ "requested": [ { "repo": "org/name", "number": 123, "title": "…", "url": "…",
                    "author": "ana", "updated_at": "ISO", "draft": false, "age_days": 2 } ],
  "updated_since_review": [ { …same, "reviewed_at": "ISO" } ] }
```

## UI
- Two sections: "Requested" and "Updated since your review".
- Each row shows `repo#number`, the title, the author avatar (reuse `mods/pr` avatar caching), the age, and a draft badge.
- Rows older than 2 days are tinted `blocked`.
- Empty: "Inbox zero".

## Actions
- Click a row: `openInSpace({folder, mod: "review", props: {pr: url}})` when a local checkout of the repo exists. Map repo → folder via spaces' folders and `git remote`. Otherwise `openUrl`.
- "Review with Claude" runs `startAgent` with a review prompt in that folder.

## Badge
`requested.length + updated_since_review.length`.

## Open questions
- What props does `review` take to open a PR? Check `mods/review/main.js`.
- Does a team review request count, or only me directly?
