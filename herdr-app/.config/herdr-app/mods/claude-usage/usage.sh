#!/bin/sh
# Prints Anthropic's OAuth usage JSON (5h/7d limits, extra usage), cached for 5 minutes.
cache="${TMPDIR:-/tmp}/herdr-claude-usage.json"
age=9999
[ -f "$cache" ] && age=$(( $(date +%s) - $(stat -f %m "$cache" 2>/dev/null || stat -c %Y "$cache") ))
if [ "$age" -gt 300 ]; then
  if [ "$(uname)" = "Darwin" ]; then
    token=$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null | jq -r '.claudeAiOauth.accessToken // empty')
  else
    token=$(jq -r '.claudeAiOauth.accessToken // empty' ~/.claude/.credentials.json 2>/dev/null)
  fi
  if [ -n "$token" ]; then
    curl -s --max-time 5 "https://api.anthropic.com/api/oauth/usage" \
      -H "Authorization: Bearer $token" -H "anthropic-beta: oauth-2025-04-20" \
      -H "Content-Type: application/json" > "$cache.tmp" 2>/dev/null \
      && jq -e .extra_usage >/dev/null 2>&1 < "$cache.tmp" && mv "$cache.tmp" "$cache" 2>/dev/null
  fi
fi
cat "$cache" 2>/dev/null
