// A PR card's Review: clone the repo if it isn't there, check the PR out in a
// worktree, open (or reuse) a space on it and open a Review tab against its
// base. Where things go comes from kit/prs.js; this runs the commands.

import { appHome, exec, home, readTextFile, run } from "herdr";
import { ensureSpace, switchActivity } from "./actions.js";
import * as prs from "./prs.js";

async function must(cmd, args, opts, what) {
  const r = await exec(cmd, args, { timeout: 120_000, ...opts });
  if (r.code !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout || `exited ${r.code}`).trim()}`);
  return r.stdout;
}

const exists = async (path) => (await exec("test", ["-d", path])).code === 0;

async function worktreeRoot() {
  const raw = await readTextFile(`${appHome()}/settings.json`);
  return prs.worktreeRoot(raw ? JSON.parse(raw)?.worktrees?.directory : undefined, home());
}

// Fast-forwards a clean checkout to the PR's latest commit; leaves local work alone.
async function fastForward(path, ref) {
  const status = await exec("git", ["status", "--porcelain"], { cwd: path });
  if (status.code !== 0 || status.stdout.trim()) return;
  await exec("git", ["merge", "--ff-only", ref], { cwd: path });
}

// onStep(label) reports progress ("Cloning…"); throws with what failed.
export async function reviewPr(cx, pr, onStep) {
  const clone = prs.clonePath(home(), pr.repo);
  if (!(await exists(`${clone}/.git`))) {
    onStep("Cloning…");
    await must("gh", ["repo", "clone", pr.repo, clone], { timeout: 600_000 }, "gh repo clone");
  }
  const git = (args, what, timeout) => must("git", args, { cwd: clone, ...(timeout ? { timeout } : {}) }, what);
  onStep("Fetching…");
  await git(["fetch", "origin", ...prs.fetchRefspecs(pr)], "git fetch", 300_000);

  const branch = prs.checkoutBranch(pr);
  const start = prs.startRef(pr);
  const trees = prs.parseWorktrees(await git(["worktree", "list", "--porcelain"], "git worktree list"));
  let path = prs.findWorktree(trees, branch)?.path ?? null;
  if (path) {
    await fastForward(path, start);
  } else {
    onStep("Making worktree…");
    path = prs.worktreePath(await worktreeRoot(), pr.repo, branch);
    const local = (await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: clone })).code === 0;
    if (local) {
      await git(["worktree", "add", path, branch], "git worktree add", 600_000);
      await fastForward(path, start);
    } else {
      const track = prs.sameRepo(pr) ? ["--track"] : ["--no-track"];
      await git(["worktree", "add", ...track, "-b", branch, path, start], "git worktree add", 600_000);
    }
  }

  onStep("Opening…");
  const space = await ensureSpace(cx, path);
  switchActivity("spaces");
  // The review mod finds its tab by this name, then renames it "Review" (as review-open does).
  const slot = Math.random().toString(36).slice(2, 10);
  run("tab.new", { space: space.id, mod: "review", name: `Review ${slot}`,
    props: { cwd: path, space: space.id, slot, base: `origin/${pr.base_ref}` } });
}
