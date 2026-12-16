#!/bin/sh
# Prints {plan, tier, usage} from Anthropic's OAuth usage endpoint (5h/7d limits, extra usage),
# or {error: "auth" | "none" | "network"}. Cached for 5 minutes; --force skips the cache.
cache="${TMPDIR:-/tmp}/herdr-claude-usage.json"
age=9999
[ -f "$cache" ] && age=$(( $(date +%s) - $(stat -f %m "$cache" 2>/dev/null || stat -c %Y "$cache") ))
if [ "$age" -le 300 ] && [ "$1" != "--force" ]; then cat "$cache"; exit 0; fi

if [ "$(uname)" = "Darwin" ]; then
  creds=$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null)
else
  creds=$(cat ~/.claude/.credentials.json 2>/dev/null)
fi
token=$(printf '%s' "$creds" | jq -r '.claudeAiOauth.accessToken // empty' 2>/dev/null)
[ -z "$token" ] && { echo '{"error":"none"}'; exit 0; }
plan=$(printf '%s' "$creds" | jq -r '.claudeAiOauth.subscriptionType // empty' 2>/dev/null)
tier=$(printf '%s' "$creds" | jq -r '.claudeAiOauth.rateLimitTier // empty' 2>/dev/null)

code=$(curl -s --max-time 8 -o "$cache.tmp" -w '%{http_code}' "https://api.anthropic.com/api/oauth/usage" \
  -H "Authorization: Bearer $token" -H "anthropic-beta: oauth-2025-04-20" -H "Content-Type: application/json")
if [ "$code" = "200" ] && jq -e 'has("five_hour") or has("extra_usage")' "$cache.tmp" >/dev/null 2>&1; then
  jq -c --arg plan "$plan" --arg tier "$tier" '{plan: $plan, tier: $tier, at: (now | floor), usage: .}' "$cache.tmp" > "$cache" && rm -f "$cache.tmp"
elif [ "$code" = "401" ] || [ "$code" = "403" ]; then
  rm -f "$cache.tmp" "$cache"; echo '{"error":"auth"}'; exit 0
else
  # Network or server trouble: keep showing the last good reading.
  rm -f "$cache.tmp"
  [ -f "$cache" ] || { echo '{"error":"network"}'; exit 0; }
fi
cat "$cache"
