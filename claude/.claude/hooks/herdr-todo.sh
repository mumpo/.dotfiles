#!/bin/sh
# UserPromptSubmit supplies cwd on stdin; a read-only check must not create lists.
input=$(cat)
cwd=$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)
[ -n "$cwd" ] || cwd=$PWD
helper="${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app/mods/todo/todo.py"
[ -f "$helper" ] || exit 0
status=$(python3 "$helper" -p "$cwd" log 2>/dev/null) || exit 0
[ "$status" = 'log: on' ] || exit 0
printf '%s\n' 'Herdr request logging is on for this project. Follow the Project to-do lists instructions: use todo to add or update actionable requests and mark existing tasks done only after checking the result. Reuse dispatched task IDs rather than adding duplicates. Do not modify task files during plan-only work.'
