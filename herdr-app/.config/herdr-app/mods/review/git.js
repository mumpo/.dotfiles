// Git for the review: the repo, the default base, the refs to pick from, the
// files changed between a base and a head (a commit, or the working tree with
// untracked files), each file's patch and its two versions' text. Paths are
// the repo root's, so run it with `cwd` = the root once that's known.

import { exec, readTextFile } from "herdr";
import { parseNameStatus, parseNumstat, splitPatches } from "./diff.js";

const DIFF = ["-c", "core.quotepath=off", "diff", "-M", "--no-color", "--no-ext-diff"];

export function repository(cwd, on = null) {
  const git = async (args, ok = [0]) => {
    const r = await exec("git", args, { cwd, on, timeout: 60000 });
    if (!ok.includes(r.code)) throw new Error((r.stderr || r.stdout || `git exited with ${r.code}`).trim().split("\n")[0]);
    return r.stdout;
  };
  const tryGit = async (args) => {
    try { return (await git(args)).trim(); } catch { return null; }
  };

  return {
    git,

    async root() {
      return (await git(["rev-parse", "--show-toplevel"])).trim();
    },

    // origin/HEAD's branch (what a PR targets), else main, else master.
    async defaultBase() {
      const remote = await tryGit(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
      if (remote) return remote;
      for (const name of ["origin/main", "main", "origin/master", "master"]) {
        if (await tryGit(["rev-parse", "--verify", "--quiet", `${name}^{commit}`])) return name;
      }
      return "HEAD";
    },

    // Uncommitted changes, untracked files included.
    async dirty() {
      return !!(await tryGit(["status", "--porcelain", "--untracked-files=normal"]));
    },

    async current() {
      return await tryGit(["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? await tryGit(["rev-parse", "--short", "HEAD"]);
    },

    async resolve(rev) {
      const sha = await tryGit(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
      if (!sha) throw new Error(`Unknown revision: ${rev}`);
      return sha;
    },

    // Branches (local, then remote) by recent commit, then the last commits.
    async refs() {
      const [heads, log] = await Promise.all([
        git(["for-each-ref", "--sort=-committerdate", "--format=%(refname)%09%(refname:short)%09%(objectname:short)%09%(committerdate:relative)%09%(contents:subject)", "refs/heads", "refs/remotes"]),
        git(["log", "-40", "--format=%h%x09%cr%x09%s", "HEAD"]),
      ]);
      const branches = heads.split("\n").filter(Boolean).map((l) => {
        const [ref, name, sha, when, subject] = l.split("\t");
        return { kind: ref.startsWith("refs/remotes/") ? "remote" : "branch", name, sha, when, subject };
      }).filter((b) => !b.name.endsWith("/HEAD") && b.name !== "origin");
      branches.sort((a, b) => (a.kind === "branch" ? 0 : 1) - (b.kind === "branch" ? 0 : 1));
      const commits = log.split("\n").filter(Boolean).map((l) => {
        const [sha, when, subject] = l.split("\t");
        return { kind: "commit", name: sha, sha, when, subject };
      });
      return [...branches, ...commits];
    },

    // {from, to, files}: `from` the merge base of base and head, `to` the
    // head's sha or null for the working tree. Files in path order.
    async compare(base, head) {
      const baseSha = await this.resolve(base);
      const headSha = head ? await this.resolve(head) : await this.resolve("HEAD");
      const from = await tryGit(["merge-base", baseSha, headSha]) ?? baseSha;
      const to = head ? headSha : null;
      const range = to ? [from, to] : [from];
      const [numstat, names, untracked, patches] = await Promise.all([
        git([...DIFF, "--numstat", "-z", ...range]),
        git([...DIFF, "--name-status", "-z", ...range]),
        to ? Promise.resolve("") : git(["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard", "-z"]),
        git([...DIFF, "-U3", ...range]),
      ]);
      const status = parseNameStatus(names);
      // One diff for every tracked file, in numstat's order; if the two
      // disagree, each file fetches its own later.
      const chunks = splitPatches(patches);
      const tracked = parseNumstat(numstat);
      const zip = chunks.length === tracked.length;
      const files = tracked.map((f, i) => ({ ...f, status: status.get(f.path) ?? "M", untracked: false, patch: zip ? chunks[i] : null }));
      // Untracked files load their diff when shown; their blob ids stand in
      // for the diff's fingerprint ("Viewed") until then.
      const paths = untracked.split("\0").filter((p) => p && !p.endsWith("/"));
      // One path git can't hash (gone since ls-files, a symlink to a
      // folder) fails its whole batch: halve it until that path is alone.
      const hash = async (batch) => {
        const out = (await git(["hash-object", "--", ...batch]).catch(() => null))?.split("\n").filter(Boolean);
        if (out?.length === batch.length) return out;
        if (batch.length === 1) return [null];
        const mid = batch.length >> 1;
        return [...(await hash(batch.slice(0, mid))), ...(await hash(batch.slice(mid)))];
      };
      const blobs = [];
      for (let i = 0; i < paths.length; i += 400) blobs.push(...(await hash(paths.slice(i, i + 400))));
      paths.forEach((path, i) => files.push({ path, old: null, add: null, del: 0, binary: false, status: "A", untracked: true, patch: null, blob: blobs[i] ?? null }));
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { from, to, files };
    },

    // An untracked file's size as a diff: {add, binary}.
    async untrackedStat(f) {
      const [stat] = parseNumstat(await git([...DIFF, "--no-index", "--numstat", "-z", "--", "/dev/null", f.path], [0, 1]));
      return { add: stat?.add ?? 0, binary: stat?.binary ?? false };
    },

    async patch(cmp, f) {
      if (f.untracked) return git([...DIFF, "--no-index", "-U3", "--", "/dev/null", f.path], [0, 1]);
      const paths = f.old ? [f.old, f.path] : [f.path];
      return git([...DIFF, "-U3", cmp.from, ...(cmp.to ? [cmp.to] : []), "--", ...paths]);
    },

    // The words that print a version on stdout (for bat), or null when the
    // file doesn't exist on that side.
    show(cmp, f, side) {
      if (side === "old") return f.status === "A" ? null : ["git", "show", `${cmp.from}:${f.old ?? f.path}`];
      if (f.status === "D") return null;
      return cmp.to ? ["git", "show", `${cmp.to}:${f.path}`] : ["cat", "--", f.path];
    },

    async text(cmp, f, side, root) {
      const words = this.show(cmp, f, side);
      if (!words) return null;
      if (words[0] === "cat") return readTextFile(`${root}/${f.path}`, { on });
      return git(words.slice(1)).catch(() => null);
    },
  };
}
