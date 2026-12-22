---
name: trim-comments
description: "Before committing, spawn a subagent that audits comments in the new code and remove the ones that only narrate what the code does. Use before any `git commit`, when the user asks to clean up comments, or for /trim-comments."
---

# Trim comments

Run this before committing. A fresh subagent reviews the comments you added, and you act on its report. The subagent only reports; you edit.

## Scope

Added lines only: staged changes plus the working tree against `HEAD` (`git diff HEAD`). If the user names files or a range, use that instead. Comments that predate the diff are out of scope and must not be touched, even if they look bad.

## Steps

1. Collect the scope with `git diff HEAD` (plus untracked files from `git status --short`). If there is nothing, stop.
2. Spawn one subagent with `subagent_type: "mumpo:comment-grumpy"`. Its prompt is only the scope: the diff, or the list of files and how to get their diff. The persona, keep rules and output format live in the agent file.
3. Check each finding against the code before acting on it. Reject a finding if the comment is outside the added lines, or if it matches a keep rule from the agent file that the subagent missed. When unsure, keep the comment.
4. For each accepted `DELETE`, remove the comment with the Edit tool. For each accepted `REWRITE`, replace it with the shorter text the subagent proposed. For each `RENAME`, make the rename only if it is local to the diff; otherwise report it and leave the comment.
5. Never delete a comment that was already in the code before this diff. Never change application logic beyond a local rename.
6. Report: comments removed, rewritten, kept on review, `RENAME` suggestions left open. Then continue with the commit.

## Notes

- Comments added only to debug or reason through the task are always `DELETE`.
- This is the mild version: a comment that earns its place survives. The goal is fewer comments that restate code, not zero comments.
