#!/usr/bin/env bash
# Runs prs-review.mjs with node and gh found even when the app's PATH lacks
# them (a Finder launch doesn't get the shell's mise shims or Homebrew).
set -euo pipefail
export PATH="$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v node >/dev/null || { echo "prs-review: node not found on $PATH" >&2; exit 1; }
command -v gh >/dev/null || { echo "prs-review: gh not found on $PATH" >&2; exit 1; }
exec node "$(dirname "$0")/prs-review.mjs"
