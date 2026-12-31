# Showing files (Herdr)

To show the user a markdown file (a plan, notes, docs), open it in Herdr's
Markdown tab with `md-open <file>[:<line>]`, not nvim. `md-open` alone opens
the folder's file navigator.

# Space groups (Herdr)

Herdr's Spaces sidebar groups spaces under titled headers. Only touch groups
when the user asks you to; never group spaces on your own initiative. Use the
`space-group` CLI. Every command prints JSON with `ok` (and `error` when it
fails). Without `--space <id>` it acts on your own space; `herdr-app ls` lists
space ids.

- `space-group ls`: groups and their spaces, in sidebar order.
- `space-group add "<title>" [--space <id>]`: put a space in that group, made
  where the space is if missing. Titles match ignoring case, so an existing
  title joins that group.
- `space-group rm [--space <id>]`: take a space out of its group.
- `space-group rename "<title>" "<new title>"`: rename a group.
- `space-group dissolve "<title>"`: ungroup all its spaces, keeping them.
