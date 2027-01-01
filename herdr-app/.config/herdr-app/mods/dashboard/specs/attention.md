# Needs your attention

## Goal
One list of everything waiting on me, as cards I can reorder as I see fit:
quick todos ("reply to Ana", "check the deploy"), PRs to review, and later
Slack threads to read, important emails and Jira issues. Each card has a kind,
shown by its icon, and the kinds mix freely in the list.

## Status
- **Built** (`widgets/attention.js`, `kit/cards.js`):
  - Todos: add, complete, reorder, schedule for another day, delete.
  - PRs to review (`jobs/prs-review.mjs`, `kit/rank.js`): polled in work hours, ranked, with New until visited, a badge on the Dashboard icon, snooze, dismiss, and Review in a worktree.
- **Next**: more kinds: Slack threads, emails, Jira (see below).

## Data
`state/dashboard/cards.json` through `kit/store.js` (`readDoc` / `updateDoc`, compare-and-swap):
```json
{ "items": [ { "id", "kind": "todo" | "pr", "date": "YYYY-MM-DD", "done", "created_at", "done_at", … } ],
  "dismissed": { "pr:<owner>/<repo>#<n>": "<head_oid>" } }
```
- The array order is the display order; groups are views over it.
- A todo adds `title, notes?`. Todos done more than 30 days ago are pruned on write.
- A PR card has id `pr:<owner>/<repo>#<n>`, `seen`, and `pr`: the job's entry. It's never done.
- The doc isn't named `attention.json`: that's the widget's job cache (`<widget id>.json`).

## PRs to review

### Job
`kind: "command"`, `argv: ["jobs/prs-review.sh"]` (puts mise's shims and Homebrew on PATH, then runs `prs-review.mjs` with node), `every: "5m"`, `days: "weekdays"`, `hours: "09:00-19:00"`,
`online: "api.github.com"`, `timeout: "120s"`, `background: true`.
- Outside work hours nothing runs by itself (⟳ still does). Offline (`scutil -r`), the run is skipped without counting as a failure; the card says "Offline".
- `background`: the layout's 0px `dashboard-bg` block polls it from app start, before the Dashboard is ever shown.
- `gh` only (already authenticated, `read:org` for team requests).

### Candidates and ranking
- Candidates: `is:pr is:open archived:false review-requested:@me` (me or my teams), plus `reviewed-by:@me` PRs with a commit after my latest review. Never my own PRs.
- Score (`kit/rank.js`, weights as named constants): direct request +40, team request +15, CODEOWNERS request (`ReviewRequest.asCodeOwner`) +20, changes lines I last touched by blame +5 + 1/line (max +30), mentioned +15, re-review +30, +2/day waiting (max +10), draft −25, bot author −20.
- Below `THRESHOLD` (20) no card: a bare team request doesn't make one.
- Blame: the PR's old-side changed lines (from each file's patch) against `blame` at the base commit, for up to 20 PRs × 15 files a run, memoised per head commit in `attention.memo.json`.
- Any failed query fails the run (the last good list stays); exit 69 when GitHub can't be reached.

### Output schema
```json
[ { "id": "org/name#123", "repo": "org/name", "number": 123, "title": "…", "body": "markdown", "url": "…",
    "author": "ana", "draft": false, "head_ref": "…", "head_repo": "org/name", "head_oid": "…",
    "base_ref": "main", "base_oid": "…", "created_at": "ISO", "updated_at": "ISO",
    "additions": 10, "deletions": 2, "changed_files": 3, "reviewed_at": "ISO" | null,
    "score": 55, "reasons": [ { "key": "direct", "label": "Requested" } ] } ]
```

### Cards
- Each fetch folds into the doc (`sync` → `reconcilePrs`):
  - New PRs go to the top of Today, best first, unseen.
  - Listed ones take the fresh data and keep their place, date and seen.
  - PRs no longer listed lose their card: merged, closed, reviewed, or the request withdrawn.
  - Dismissing a card keeps it away until the PR gets a new commit, which also brings back a card I've reviewed, as New.
- Badge: the unseen PR cards, on the Dashboard icon (`activity.badges.dashboard.attention`).

## UI
- Rows: a todo's checkbox and title; a PR's icon (muted for a draft), title, New, then `repo#n · author · age` and its top two reasons.
- PR row actions on hover or ring: Review, Schedule (snooze), Dismiss.
- A PR's page: ‹ back, **Review**, GitHub and ⋯ (Dismiss) in the bar; `repo#n`, the title, then Date, Author, Branch (`head → base`), Changes, Updated, Why (the reasons and score), and the description as Markdown. Opening it, Review or GitHub mark the card seen.
- PR keys: `r` review, `g` GitHub, backspace dismisses; `x`, `e` and `i` do nothing.
- **Today**: open tasks due today or earlier, then the ones done today (faded and struck through).
  - Unfinished tasks from past days roll into Today silently.
  - Tasks done on an earlier day are hidden.
- **Upcoming**: tasks scheduled later, by date, each with a chip ("Tomorrow", "Mon 4 Jan").
- An input row at the top adds a task to Today (Enter).
- Each row has a grip, a checkbox and the title. On hover or selection it also shows schedule (calendar popover: Today, Tomorrow, Next Monday, or a day in the month grid) and delete.
- Clicking a row opens the task as a **page** that replaces the whole widget, laid out like a Notion database item:
  - A top bar with "‹ Needs your attention" (back, on press; Esc too) and a "⋯" menu holding "Delete task".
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
- Review (a PR card, `kit/review.js`; paths from `kit/prs.js`):
  1. Clone to `~/dev/<owner>/<repo>` (the project-clone convention) if it isn't there.
  2. Fetch `refs/pull/<n>/head` (forks too), the PR's branch when it's in the repo, and the base.
  3. Check out in a worktree at `<worktrees.directory>/<repo>/<slug(branch)>`, as the shipped worktree mod does, so the sidebar nests it under the repo. A same-repo PR gets its own branch, tracking, so fixes can be pushed; a fork's gets `pr-<n>`. An existing checkout of the branch is reused, fast-forwarded when clean.
  4. Open (or reuse) the space there and a Review tab against `origin/<base>`.
  - The button shows each step; a failure posts an error notification.
- Next, for more kinds: Slack threads and emails as cards with their own job, reconcile and page.
- Next: click a Jira row to `openUrl`, or `startAgent` "start TU-1234" in its repo. This fits the existing `task-implement` flow in `~/.claude/bin/task`.
- Next: "Star for today" pins a Jira issue to Today (kept locally).
- Later: transition Jira status from the row.

## Badge
The PR cards not opened yet (New).

## Open questions
- Jira site URL and project filters?
- Should local tasks sync anywhere (Jira personal tasks, Notion), or stay local?
