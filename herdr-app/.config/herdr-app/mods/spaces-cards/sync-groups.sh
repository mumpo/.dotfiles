#!/usr/bin/env bash
# Copies groups.js (the canonical copy) into the mods that use space groups.
# Mods can't import each other, so each needs its own copy;
# mods/spaces-cards/groups-sync.test.mjs fails when a copy has drifted.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mods="$(dirname "$here")"

for mod in space-group space-ungroup quick-jump; do
  cp "$here/groups.js" "$mods/$mod/groups.js"
  echo "synced groups.js -> mods/$mod"
done
