#!/usr/bin/env bash
# Copies the shared Markdown editor (editor/, the canonical copy) into the
# mods that embed it. Mods can't import each other, so each needs its own copy;
# mods/dashboard/editor-sync.test.mjs fails when a copy has drifted.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mods="$(dirname "$here")"

for mod in dashboard; do
  # The app writes its own .d.ts and jsconfig.json into every folder.
  rsync -a --delete --exclude '*.d.ts' --exclude 'jsconfig.json' "$here/editor/" "$mods/$mod/editor/"
  echo "synced editor -> mods/$mod/editor"
done
