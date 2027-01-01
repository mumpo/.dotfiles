#!/usr/bin/env bash
# Runs one dashboard job and writes its cache file atomically.
#
#   run-job.sh <state-dir> <id> [--claude] [--stdin <file>] [--timeout <s>] -- <argv...>
#
# <argv> prints the widget's data as JSON on stdout. With --claude it is a
# `claude -p --output-format json --json-schema …` run, and the data is its
# structured output. The cache <state-dir>/<id>.json is
#   { ok, fetched_at, duration_ms, data, error, failures, failed_at }   (times: ms epoch)
# A failure keeps the last good data and fetched_at. stderr goes to <id>.log.
# Exit 69 (EX_UNAVAILABLE) means offline: the cache is left as it was, not a failure.
# <id>.lock is a directory (mkdir is atomic): a second run exits 75 while it's fresh.
set -uo pipefail

state=$1 id=$2; shift 2
claude=0 stdin=/dev/null timeout=600
while [ $# -gt 0 ]; do
  case $1 in
    --claude) claude=1; shift ;;
    --stdin) stdin=$2; shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
    --) shift; break ;;
    *) echo "run-job: unknown option $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$state"
cache=$state/$id.json lock=$state/$id.lock log=$state/$id.log
now_ms() { echo $(( $(date +%s) * 1000 )); }

if ! mkdir "$lock" 2>/dev/null; then
  started=$(jq -r '.started_at // 0' "$lock/info.json" 2>/dev/null || echo 0)
  if [ $(( $(now_ms) - started )) -lt $(( timeout * 1000 )) ]; then exit 75; fi
  rm -rf "$lock" && mkdir "$lock" || exit 75
fi
trap 'rm -rf "$lock"' EXIT
start=$(now_ms)
printf '{"started_at":%s,"pid":%s}\n' "$start" "$$" > "$lock/info.json"

out=$(mktemp "$state/.$id.out.XXXXXX")
trap 'rm -rf "$lock" "$out"' EXIT
"$@" < "$stdin" > "$out" 2> "$log"
code=$?
end=$(now_ms)
[ $code -eq 69 ] && exit 69

data=
if [ $code -eq 0 ]; then
  if [ $claude -eq 1 ]; then
    # The envelope says is_error on a failed run; structured_output holds the schema'd answer.
    if jq -e '.is_error == true' "$out" >/dev/null 2>&1; then
      jq -r '.result // "claude run failed"' "$out" >> "$log"; code=1
    else
      data=$(jq -c '.structured_output // (.result | fromjson? ) // error("no structured output")' "$out" 2>>"$log") || code=1
    fi
  else
    data=$(jq -c '.' "$out" 2>>"$log") || { echo "stdout is not JSON" >> "$log"; code=1; }
  fi
fi

previous=$(cat "$cache" 2>/dev/null || echo '{}')
jq -n '$p | if type == "object" then . else {} end' --argjson p "$previous" > /dev/null 2>&1 || previous='{}'
tmp=$(mktemp "$state/.$id.json.XXXXXX")
if [ $code -eq 0 ]; then
  jq -n --argjson data "$data" --argjson at "$end" --argjson took $(( end - start )) \
    '{ok: true, fetched_at: $at, duration_ms: $took, data: $data, error: null, failures: 0, failed_at: null}' > "$tmp"
else
  jq -n --argjson p "$previous" --arg err "$(tail -n 20 "$log")" --argjson at "$end" --argjson took $(( end - start )) --argjson code "$code" \
    '$p + {ok: false, duration_ms: $took, error: (if $err == "" then "exited \($code)" else $err end), failures: (($p.failures // 0) + 1), failed_at: $at}' > "$tmp"
fi
mv "$tmp" "$cache"
exit $code
