import test from "node:test";
import assert from "node:assert/strict";
import { checkoutBranch, clonePath, fetchRefspecs, findWorktree, parseWorktrees, slug, startRef, worktreePath, worktreeRoot } from "./kit/prs.js";

const ours = { repo: "acme/web", head_repo: "acme/web", head_ref: "ana/fix-login", base_ref: "main", number: 7 };
const fork = { ...ours, head_repo: "bob/web", head_ref: "main" };

test("a same-repo PR checks out its branch; a fork's gets pr-<n>", () => {
  assert.equal(checkoutBranch(ours), "ana/fix-login");
  assert.equal(startRef(ours), "origin/ana/fix-login");
  assert.equal(checkoutBranch(fork), "pr-7");
  assert.equal(startRef(fork), "origin/pr/7");
  assert.equal(checkoutBranch({ ...ours, head_repo: null }), "pr-7", "a deleted fork");
});

test("fetch the PR head, our branch and the base", () => {
  assert.deepEqual(fetchRefspecs(ours), [
    "+refs/pull/7/head:refs/remotes/origin/pr/7",
    "+refs/heads/ana/fix-login:refs/remotes/origin/ana/fix-login",
    "+refs/heads/main:refs/remotes/origin/main",
  ]);
  assert.equal(fetchRefspecs(fork).length, 2);
});

test("paths: the clone under ~/dev, the worktree like the worktree mod's", () => {
  assert.equal(clonePath("/Users/ana", "acme/web"), "/Users/ana/dev/acme/web");
  assert.equal(worktreeRoot(undefined, "/Users/ana/"), "/Users/ana/.herdr/worktrees");
  assert.equal(worktreeRoot("~/wt/", "/Users/ana"), "/Users/ana/wt");
  assert.throws(() => worktreeRoot("wt", "/Users/ana"));
  assert.equal(worktreePath("/Users/ana/wt", "acme/web", "ana/fix-login"), "/Users/ana/wt/web/ana-fix-login");
  assert.match(slug("///"), /^branch-[0-9a-f]{8}$/);
});

test("parseWorktrees reads git's porcelain list", () => {
  const text = [
    "worktree /Users/ana/dev/acme/web", "HEAD abc", "branch refs/heads/main", "",
    "worktree /Users/ana/wt/web/ana-fix-login", "HEAD def", "branch refs/heads/ana/fix-login", "",
    "worktree /tmp/detached", "HEAD 123", "detached", "",
  ].join("\n");
  const trees = parseWorktrees(text);
  assert.deepEqual(trees.map(t => t.branch), ["main", "ana/fix-login", null]);
  assert.equal(findWorktree(trees, "ana/fix-login").path, "/Users/ana/wt/web/ana-fix-login");
  assert.equal(findWorktree(trees, "pr-7"), null);
});
