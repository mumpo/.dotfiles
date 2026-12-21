# CLAUDE.md

- I'm an expert, treat me as such.
- Always respect my formatting preferences
- Don't delete a comment that's already in the code - it's there for a reason
- If you add comments for reasoning and/or debugging, remove them after completing the task
- In JS/TS projects, use `yarn` instead of `npm`
- Edit files with the Edit tool (Read the region first), not `python3`/`sed` heredocs through Bash; keep shell scripts for edits Edit can't do (mass rewrites)
- Keep `git commit` and `git push` as separate, plain Bash calls: don't chain them with file edits or checks
- To show me a diff in Herdr's Review tab, run `review-open [-C <dir>] [<base> [<head>]]` (base defaults to the default branch, head to the working tree)
- To show me a markdown file (a plan, notes, docs), open it in Herdr's Markdown tab with `md-open <file>[:<line>]`, not nvim; `md-open` alone opens the folder's file navigator

## Tooling for shell interactions 
Is it about finding FILES? use 'fd' 
Is it about finding TEXT/strings? use 'rg' 
Is it about finding CODE STRUCTURE? use 'ast-grep'
Is it about interacting with JSON? use 'jq'

@RTK.md
