#!/usr/bin/env bash
# Demo job: a few facts about this machine, as JSON. Delete with widgets/demo.js.
set -euo pipefail
[ -f "$(dirname "$0")/../../../state/dashboard/demo.fail" ] && { echo "demo failure on purpose" >&2; exit 1; }
load=$(sysctl -n vm.loadavg | awk '{print $2}')
jq -n --arg host "$(hostname -s)" --arg load "$load" --arg time "$(date +%H:%M:%S)" \
  --argjson agents "$(hc ls --json 2>/dev/null | jq 'length' 2>/dev/null || echo 0)" \
  '{host: $host, load: $load, time: $time, terminals: $agents}'
