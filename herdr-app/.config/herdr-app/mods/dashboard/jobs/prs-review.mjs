#!/usr/bin/env node
// The Needs your attention widget's PR job: open PRs that need my review, ranked
// (kit/rank.js), as a JSON array on stdout, best first. Candidates are PRs
// requesting my review (me or my teams) and PRs I reviewed that got commits since.
//
// It never prints a partial list: any failed query fails the run, and the widget
// keeps the last good list. Exit 69 when GitHub can't be reached (run-job.sh
// then leaves the cache alone). Blame results are memoised per PR commit in
// state/dashboard/attention.memo.json, so an unchanged PR costs no calls.

import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BLAME_REACH, THRESHOLD, changedOldLines, myLines, score, signals } from "../kit/rank.js";

const OFFLINE = 69;
const MEMO = fileURLToPath(new URL("../../../state/dashboard/attention.memo.json", import.meta.url));
const BLAME_PRS = 20;
const BLAME_FILES = 15;
const BLAME_MAX_CHANGES = 2000;
const NETWORK = /dial tcp|no such host|could not resolve|connection refused|network is unreachable|i\/o timeout|TLS handshake|connection reset|unexpected EOF/i;

class Offline extends Error {}
const lowerEq = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();

function gh(args) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const stderr = String(e.stderr ?? e.message);
    if (NETWORK.test(stderr)) throw new Offline(stderr.trim());
    throw new Error(`gh ${args.slice(0, 2).join(" ")}: ${stderr.trim()}`);
  }
}

function graphql(query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push("-F", `${k}=${v}`);
  const res = JSON.parse(gh(args));
  if (res.errors?.length) throw new Error(res.errors.map(e => e.message).join("; "));
  return res.data;
}

const PR_FIELDS = `
  number title body url isDraft createdAt updatedAt additions deletions changedFiles
  headRefName headRefOid baseRefName baseRefOid
  repository { nameWithOwner }
  headRepository { nameWithOwner }
  author { login }
  reviewRequests(first: 50) { nodes { asCodeOwner requestedReviewer {
    ... on User { login }
    ... on Team { slug organization { login } } } } }
  reviews(author: $login, last: 1) { nodes { submittedAt } }
  commits(last: 1) { nodes { commit { committedDate } } }
  comments(last: 50) { nodes { body } }`;

const SEARCH = `query($q: String!, $login: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PR_FIELDS} } } } }`;

function search(q, login) {
  const nodes = [];
  let after = null;
  do {
    const { search: page } = graphql(SEARCH, { q, login, after });
    nodes.push(...page.nodes.filter(n => n?.number != null));
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return nodes;
}

function teams() {
  try {
    return gh(["api", "user/teams", "--paginate", "--jq", ".[] | \"\\(.organization.login)/\\(.slug)\""])
      .split("\n").filter(Boolean);
  } catch (e) {
    if (e instanceof Offline) throw e;
    // Without read:org there are no team requests to match; the rest still works.
    process.stderr.write(`teams: ${e.message}\n`);
    return [];
  }
}

function readMemo() {
  try { return JSON.parse(readFileSync(MEMO, "utf8")); } catch { return {}; }
}

function writeMemo(memo) {
  const tmp = `${MEMO}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(memo) + "\n");
  renameSync(tmp, MEMO);
}

// Lines this PR changes that I last touched, from blame at its base commit.
function blameLines(node, login) {
  const [owner, name] = node.repository.nameWithOwner.split("/");
  const files = gh(["api", `repos/${owner}/${name}/pulls/${node.number}/files?per_page=100`, "--jq", ".[] | @json"])
    .split("\n").filter(Boolean).map(l => JSON.parse(l))
    .filter(f => f.status !== "added" && f.patch && f.changes <= BLAME_MAX_CHANGES)
    .sort((a, b) => b.deletions - a.deletions)
    .slice(0, BLAME_FILES);
  if (!files.length) return 0;
  const fields = files.map((f, i) => `f${i}: blame(path: ${JSON.stringify(f.previous_filename ?? f.filename)}) {
    ranges { startingLine endingLine commit { authors(first: 3) { nodes { user { login } } } } } }`).join("\n");
  const data = graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
    repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { ${fields} } } } }`,
  { owner, name, oid: node.baseRefOid });
  const commit = data.repository?.object ?? {};
  return files.reduce((sum, f, i) => {
    const ranges = (commit[`f${i}`]?.ranges ?? []).map(r => ({
      start: r.startingLine, end: r.endingLine,
      logins: (r.commit?.authors?.nodes ?? []).map(a => a.user?.login).filter(Boolean),
    }));
    return sum + myLines(ranges, changedOldLines(f.patch), login);
  }, 0);
}

function entry(node, ranked, s) {
  const repo = node.repository.nameWithOwner;
  return {
    id: `${repo}#${node.number}`, repo, number: node.number,
    title: node.title, body: node.body ?? "", url: node.url,
    author: node.author?.login ?? "ghost", draft: Boolean(node.isDraft),
    head_ref: node.headRefName, head_repo: node.headRepository?.nameWithOwner ?? null, head_oid: node.headRefOid,
    base_ref: node.baseRefName, base_oid: node.baseRefOid,
    created_at: node.createdAt, updated_at: node.updatedAt,
    additions: node.additions, deletions: node.deletions, changed_files: node.changedFiles,
    reviewed_at: s.reviewed_at,
    score: ranked.score, reasons: ranked.reasons,
  };
}

function main() {
  const { viewer } = graphql("query { viewer { login } }");
  const me = { login: viewer.login, teams: teams() };
  const now = Date.now();
  const byId = new Map();
  for (const q of ["review-requested:@me", "reviewed-by:@me"]) {
    for (const node of search(`is:pr is:open archived:false ${q}`, me.login)) {
      byId.set(`${node.repository.nameWithOwner}#${node.number}`, node);
    }
  }
  const candidates = [...byId.values()]
    .filter(n => !lowerEq(n.author?.login, me.login))
    .map(node => ({ node, s: signals(node, me, now) }))
    // Reviewed-by PRs only count with commits since my review (or a new request).
    .filter(({ s }) => s.direct || s.team || s.rereview)
    .map(c => ({ ...c, base: score(c.s).score }))
    .sort((a, b) => b.base - a.base);

  const memo = readMemo();
  const nextMemo = {};
  let blamed = 0;
  for (const c of candidates) {
    const key = `${c.node.repository.nameWithOwner}#${c.node.number}@${c.node.headRefOid}`;
    if (key in memo) { c.s.my_lines = memo[key]; nextMemo[key] = memo[key]; continue; }
    if (c.base + BLAME_REACH < THRESHOLD || blamed >= BLAME_PRS) continue;
    blamed++;
    try {
      c.s.my_lines = blameLines(c.node, me.login);
      nextMemo[key] = c.s.my_lines;
    } catch (e) {
      if (e instanceof Offline) throw e;
      // Blame is a hint: a file it can't read mustn't drop the PR. Retried next run.
      process.stderr.write(`blame ${key}: ${e.message}\n`);
    }
  }
  writeMemo(nextMemo);

  const out = candidates
    .map(c => ({ c, ranked: score(c.s) }))
    .filter(({ ranked }) => ranked.score >= THRESHOLD)
    .sort((a, b) => b.ranked.score - a.ranked.score)
    .map(({ c, ranked }) => entry(c.node, ranked, c.s));
  process.stdout.write(JSON.stringify(out) + "\n");
}

try {
  main();
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exit(e instanceof Offline ? OFFLINE : 1);
}
