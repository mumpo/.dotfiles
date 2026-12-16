#!/bin/sh
# Prints {usage} from ChatGPT's Codex usage endpoint (5h/weekly windows, credits), using the
# Codex CLI's login, or {error: "auth" | "none" | "network"}. Cached for 5 minutes; --force
# skips the cache. Never refreshes the token: that would rotate it under the Codex CLI.
cache="${TMPDIR:-/tmp}/herdr-codex-usage.json"
age=9999
[ -f "$cache" ] && age=$(( $(date +%s) - $(stat -f %m "$cache" 2>/dev/null || stat -c %Y "$cache") ))
if [ "$age" -le 300 ] && [ "$1" != "--force" ]; then cat "$cache"; exit 0; fi

auth="${CODEX_HOME:-$HOME/.codex}/auth.json"
token=$(jq -r '.tokens.access_token // empty' "$auth" 2>/dev/null)
account=$(jq -r '.tokens.account_id // empty' "$auth" 2>/dev/null)
[ -z "$token" ] && { echo '{"error":"none"}'; exit 0; }

code=$(curl -s --max-time 8 -o "$cache.tmp" -w '%{http_code}' "https://chatgpt.com/backend-api/wham/usage" \
  -H "Authorization: Bearer $token" ${account:+-H "ChatGPT-Account-Id: $account"} -H "User-Agent: herdr")
if [ "$code" = "200" ] && jq -e '.plan_type | type == "string"' "$cache.tmp" >/dev/null 2>&1; then
  jq -c '{at: (now | floor), usage: .}' "$cache.tmp" > "$cache" && rm -f "$cache.tmp"
elif [ "$code" = "401" ] || [ "$code" = "403" ]; then
  rm -f "$cache.tmp" "$cache"; echo '{"error":"auth"}'; exit 0
else
  rm -f "$cache.tmp"
  [ -f "$cache" ] || { echo '{"error":"network"}'; exit 0; }
fi
cat "$cache"
