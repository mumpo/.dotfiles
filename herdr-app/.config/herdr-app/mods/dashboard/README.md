# Dashboard

The Dashboard activity: widgets to get up to speed with the day. The activity
bar (`mods/activity-bar`) switches the window between activities, each a child
of the `activities` stack in `layouts/github.json`.

## Pieces

```
layouts/github.json   root row: activity-bar | activities (stack)
                        spaces-activity     the Spaces layout as it was
                        dashboard-activity  header block + one block per widget
main.js               one copy per block: props {part: "header" | "background"} or {widget, ...overrides}
kit/schedule.js       when a job is due (pure, tested by schedule.test.mjs)
kit/jobs.js           job config, running jobs, reading caches and locks
kit/runner.js         one widget's job kept fresh: cache, watch, 30 s tick, offline skip, sync
kit/card.js           widget chrome: title, freshness, failure, offline, refresh, peek
kit/actions.js        switchActivity, goToSpace, openInSpace, ensureSpace, startAgent, openUrl
kit/badges.js         publishBadge: a widget's count on the Dashboard icon
kit/store.js          documents the dashboard owns (attention cards), compare-and-swap
kit/cards.js          the attention widget's cards: todos and PRs, reconcile (pure, tested by cards.test.mjs)
kit/rank.js           how much a PR needs my review, blame overlap (pure, tested by rank.test.mjs)
kit/prs.js            where a PR's Review goes: clone, branch, worktree (pure, tested by prs.test.mjs)
kit/review.js         a PR card's Review: clone, worktree, space, Review tab
kit/focus.js          the focused widget (accent border), moved with ctrl+h/j/k/l
kit/grid.js           which widget is left/right/up/down of another, from the layout (pure, tested by grid.test.mjs)
kit/ring.js           the attention widget's focus ring: Tab between areas, j/k items, h/l controls (pure, tested by ring.test.mjs)
editor/               the Markdown editor, a copy of mods/markdown/editor/: edit there, then
                        run mods/markdown/sync-editor.sh (editor-sync.test.mjs checks the copy)
widgets/index.js      the registry props.widget names
widgets/*.js          widgets
jobs/run-job.sh       runs a job, owns its lock, writes its cache atomically
jobs/*                per-widget scripts, prompts and schemas
specs/*.md            what each widget should be, to build one per session
```

Widgets are **layout blocks**, so the layout decides arrangement, sizes and
cadence. Rearrange by editing `dashboard-body` in the layout:

```json
{ "id": "w-prs-review", "type": "block", "content": { "mod": "dashboard", "props": { "widget": "prs-review", "every": "2m" } } }
```

## A widget

```js
export const prsReview = {
  id: "prs-review",                       // also the cache file's name
  title: "Needs my review",
  icon: "mods/dashboard/icons/pr.svg",
  job: {
    kind: "command",                      // or "claude"
    argv: ["jobs/prs-review.sh"],         // command: prints the data as JSON
    // prompt: "jobs/x.md", schema: "jobs/x.schema.json", model: "sonnet", args: ["--allowedTools", "mcp__slack__*"],
    every: "5m",                          // and/or at: ["09:00", "13:00"], days: "weekdays" | "daily" | [1, 2, 3]
    hours: "09:00-19:00",                 // with every: only inside this window, on `days`
    timeout: "60s",                       // default 60s command, 15m claude
    whenHidden: "pause",                  // window hidden: "pause" (command default) or "run" (claude default)
    online: "api.github.com",             // skip runs while this host isn't reachable
    background: true,                     // polled from app start by the background copy
  },
  badge: (data) => data.length || null,   // optional: counts on the Dashboard icon
  render: (data, { t, props, actions, cx }) => /* gpui elements */,
};
```

Then add it to `widgets/index.js` and place a block in the layout. Block props
override `every`, `at`, `days`, `hours`, `timeout`, `whenHidden` and `model`.
`props.title` overrides the title.

A widget that owns its state (inputs, a document it edits) gives a `view`
instead of `job` + `render`: a `View` class, created once per block with the
block props and framed by the card (no freshness, no ⟳). It reads and writes
its documents through `kit/store.js` and watches `state/dashboard/` itself.
`widgets/attention.js` is one; a widget can have both a `view` and a `job`.
With both, `sync: async (state) => …` folds each new fetch into its document
(called once per `fetched_at`, by whichever copy loads it first; it must be idempotent).

## Jobs

- Each widget copy checks every 30 s whether its job is due (`kit/schedule.js`):
  - `every`: the data is older than the interval;
  - `at`: a slot passed since the last fetch. A slot missed while Herdr was closed runs as soon as it opens;
  - after a failure: exponential backoff, from 1 m up to 30 m;
  - with `every`, `days` and `hours` make a window: outside it nothing is due, and
    stale data runs as soon as it opens (Monday 09:00).

  ⟳ on a card or **Refresh all** in the header runs at once.
- `online: "<host>"`: before a run, `scutil -r <host>` (no traffic). Unreachable, the run is
  skipped (no failure, no backoff) and the card says "Offline". A job exiting 69 mid-run means
  the same: `run-job.sh` leaves the cache as it was.
- Widget copies start the first time the Dashboard shows. `background: true` jobs also run
  from the `{part: "background"}` copy, a 0px block (`dashboard-bg`) outside the activities
  stack, with the overrides of the block that places the widget. Both copies can tick: the
  lock and the cache's freshness stop a double run.
- `jobs/run-job.sh` takes a lock (`state/dashboard/<id>.lock/`), runs the job and
  writes `state/dashboard/<id>.json`:
  `{ok, fetched_at, duration_ms, data, error, failures, failed_at}`.
  A failure keeps the last good data. stderr goes to `<id>.log`.
- `command` jobs run through `exec`. `claude` jobs run as a herdr-core terminal
  (`hc run --bg --rm`, label `herdr.dashboard=<id>`), invoking
  `claude -p --output-format json --json-schema <schema>` with the prompt on
  stdin, from `state/dashboard/`. The card's terminal icon peeks at a run in
  flight, and the structured output becomes `data`.
- Views read only the cache and watch `state/dashboard/`. A restart shows the
  last data at once.
- Secrets never go in the repo: scripts read them from the Keychain, e.g.
  `security find-generic-password -s herdr-dashboard-slack -w`.

## Shared state

- `activity.current`: the activity shown, as set by the activity bar.
- `activity.lastPane`: the pane to focus on return to Spaces.
- `activity.badges`: `{dashboard: {<widget>: number | true | null}}`. The activity bar sums it.
  `attention` is its unseen PR cards.
- `dashboard.refreshAll`: a timestamp; widgets refresh when it changes.
- `dashboard.focus`: the focused widget's id (else the layout's first). It takes the
  keyboard when picked and when the Dashboard comes up. ctrl+h/j/k/l go to `pane-nav`
  (its block sits outside the activities stack), which sends `dashboard.left` … while
  the Dashboard is current; every copy gets it and the focused one picks its neighbour.
  Herdr's `pane.go` doesn't move between these blocks, and a `mod:dashboard` keys
  section doesn't apply to them.
  A `view` widget gets a `slot` prop and registers how it takes the keyboard with
  `onFocus(slot, fn)`.

## Checks

```sh
herdr-app check ~/.config/herdr-app/mods/dashboard
node --test ~/.config/herdr-app/mods/dashboard/*.test.mjs
```

The `demo` and `demo-llm` widgets exercise both job kinds. To see the failure
state, `touch state/dashboard/demo.fail`. Delete the demos once real widgets
cover both kinds.
