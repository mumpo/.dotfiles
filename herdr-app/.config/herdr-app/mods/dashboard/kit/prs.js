// Where a PR card's Review puts things (pure, tested by prs.test.mjs): the
// clone, the branch and the worktree. kit/review.js runs the git commands.
// The worktree path and slug mirror the shipped worktree mod
// (mods/worktree/main.js), so the Spaces sidebar nests the space under its repo.

// Clones live at ~/dev/<owner>/<repo>, as project-clone and project-picker make them.
export const clonePath = (home, repo) => `${home}/dev/${repo}`;

export const sameRepo = (pr) => pr.head_repo === pr.repo;

// A same-repo PR checks out its own branch (so fixes can be pushed); a fork's gets pr-<n>.
export const checkoutBranch = (pr) => (sameRepo(pr) ? pr.head_ref : `pr-${pr.number}`);

// The remote ref the checkout starts from and fast-forwards to.
export const startRef = (pr) => (sameRepo(pr) ? `origin/${pr.head_ref}` : `origin/pr/${pr.number}`);

// What to fetch: the PR head (works for forks), its branch when it's ours, and the base.
export function fetchRefspecs(pr) {
  const specs = [`+refs/pull/${pr.number}/head:refs/remotes/origin/pr/${pr.number}`];
  if (sameRepo(pr)) specs.push(`+refs/heads/${pr.head_ref}:refs/remotes/origin/${pr.head_ref}`);
  specs.push(`+refs/heads/${pr.base_ref}:refs/remotes/origin/${pr.base_ref}`);
  return specs;
}

// settings.json's worktrees.directory (default ~/.herdr/worktrees) as an absolute path.
export function worktreeRoot(directory, home) {
  const dir = directory ?? "~/.herdr/worktrees";
  if (typeof dir !== "string" || !dir.trim()) throw new Error("worktrees.directory must be a non-empty path.");
  let path = dir.replace(/\\/g, "/");
  if (path === "~" || path.startsWith("~/")) path = home.replace(/\\/g, "/").replace(/\/$/, "") + path.slice(1);
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) throw new Error("worktrees.directory must be an absolute path or start with ~/.");
  return path.replace(/\/+$/, "");
}

export function slug(branch) {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  // Hash the original name so symbol-only branches do not share a folder.
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export const worktreePath = (root, repo, branch) => `${root}/${repo.split("/").at(-1)}/${slug(branch)}`;

// `git worktree list --porcelain` → [{ path, branch }] (branch without refs/heads/, null when detached).
export function parseWorktrees(text) {
  return String(text ?? "").split(/\n\n+/).map((block) => {
    const lines = block.split("\n");
    const path = lines.find(l => l.startsWith("worktree "))?.slice(9) ?? null;
    const ref = lines.find(l => l.startsWith("branch "))?.slice(7) ?? null;
    return path ? { path, branch: ref ? ref.replace(/^refs\/heads\//, "") : null } : null;
  }).filter(Boolean);
}

export const findWorktree = (trees, branch) => trees.find(t => t.branch === branch) ?? null;
