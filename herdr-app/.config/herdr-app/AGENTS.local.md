# Local setup notes

## Space groups

The Spaces sidebar (`mods/spaces-cards`, layout `github`) groups spaces under
titled, collapsible headers, one level deep. Only change groups when the person
asks; never group spaces on your own initiative. Use `space-group` (in `~/.local/bin`):

```sh
space-group ls                          # groups and their spaces, in sidebar order (JSON)
space-group add "Billing: invoices v2"  # put your space in that group (made where your space is if missing)
space-group add "Billing: invoices v2" --space <id>   # another space (ids: herdr-app ls)
space-group rm [--space <id>]           # take a space out of its group
space-group rename "<title>" "<new title>"
space-group dissolve "<title>"          # ungroup all its spaces, leaving them in place
```

- Without `--space` it acts on your own space (found from `$HC_TERMINAL_ID`), else the one shown.
- Titles match ignoring case and extra spaces, and are unique per machine: `add` with
  an existing title joins that group. Run `space-group ls` first to reuse a title.
- Every command prints `{ "ok": true, ... }` or `{ "ok": false, "error": ... }` and
  exits 1 on errors. It needs the Herdr window open with the `github` layout.
- Group state lives in shared `"space.groups"`; don't edit `shared.json` by hand.
  Grouping keeps a group's spaces next to each other in the app's space order, so
  `space.move` on a grouped space can split it until the next group change.
