import test from "node:test";
import assert from "node:assert/strict";
import { THRESHOLD, changedOldLines, myLines, score, signals } from "./kit/rank.js";

const NOW = new Date(2027, 0, 4, 10).getTime();
const me = { login: "ana", teams: ["acme/web"] };
const user = (login, asCodeOwner = false) => ({ asCodeOwner, requestedReviewer: { login } });
const team = (org, slug, asCodeOwner = false) => ({ asCodeOwner, requestedReviewer: { slug, organization: { login: org } } });
const node = (extra = {}) => ({
  author: { login: "bob" }, isDraft: false, body: "", createdAt: new Date(NOW).toISOString(),
  reviewRequests: { nodes: [] }, comments: { nodes: [] }, reviews: { nodes: [] }, commits: { nodes: [] }, ...extra,
});
const keys = (r) => r.reasons.map(x => x.key);

test("signals: direct and team requests, and which came from CODEOWNERS", () => {
  const s = signals(node({ reviewRequests: { nodes: [user("Ana"), team("acme", "web", true), team("acme", "ops", true)] } }), me, NOW);
  assert.equal(s.direct, true);
  assert.equal(s.team, true);
  assert.equal(s.codeowner, true);
  const other = signals(node({ reviewRequests: { nodes: [team("acme", "ops", true)] } }), me, NOW);
  assert.deepEqual([other.direct, other.team, other.codeowner], [false, false, false], "another team's codeowner request isn't mine");
});

test("signals: mentions are whole logins, in the body or a comment", () => {
  assert.equal(signals(node({ body: "cc @ana please" }), me, NOW).mentioned, true);
  assert.equal(signals(node({ comments: { nodes: [{ body: "@Ana?" }] } }), me, NOW).mentioned, true);
  assert.equal(signals(node({ body: "@anabel and @ana-bot" }), me, NOW).mentioned, false);
  assert.equal(signals(node({ body: "mail ana@acme.com" }), me, NOW).mentioned, false);
});

test("signals: re-review when a commit came after my last review", () => {
  const reviewed = (at, committed) => node({ reviews: { nodes: [{ submittedAt: at }] }, commits: { nodes: [{ commit: { committedDate: committed } }] } });
  assert.equal(signals(reviewed("2027-01-02T10:00:00Z", "2027-01-03T10:00:00Z"), me, NOW).rereview, true);
  assert.equal(signals(reviewed("2027-01-03T10:00:00Z", "2027-01-02T10:00:00Z"), me, NOW).rereview, false);
  assert.equal(signals(node(), me, NOW).rereview, false);
});

test("signals: age, draft and bots", () => {
  const s = signals(node({ createdAt: new Date(NOW - 3.5 * 86_400_000).toISOString(), isDraft: true, author: { login: "dependabot[bot]" } }), me, NOW);
  assert.deepEqual([s.age_days, s.draft, s.bot], [3, true, true]);
});

test("score: a bare team request is under the threshold, a codeowner one isn't", () => {
  const base = { direct: false, team: false, codeowner: false, mentioned: false, rereview: false, draft: false, bot: false, age_days: 0, my_lines: 0 };
  assert.ok(score({ ...base, team: true }).score < THRESHOLD);
  assert.ok(score({ ...base, team: true, codeowner: true }).score >= THRESHOLD);
  assert.ok(score({ ...base, direct: true }).score >= THRESHOLD);
  assert.ok(score({ ...base, rereview: true }).score >= THRESHOLD);
  assert.ok(score({ ...base, direct: true, draft: true, bot: true }).score < THRESHOLD, "a bot's draft");
  assert.deepEqual(keys(score({ ...base, direct: true, team: true, my_lines: 3, age_days: 9 })), ["direct", "mycode"]);
  assert.equal(score({ ...base, my_lines: 1 }).reasons[0].label, "Your code · 1 line");
  assert.equal(score({ ...base, age_days: 100 }).score, 10, "age caps");
  assert.equal(score({ ...base, my_lines: 500 }).score, 30, "blame caps");
});

test("changedOldLines: deleted lines, and where a pure insertion goes", () => {
  const patch = [
    "@@ -10,6 +10,7 @@ function f() {",
    " a",          // 10
    "-b",          // 11 deleted
    "+B",
    " c",          // 12
    " d",          // 13
    "+inserted",   // after 13
    " e",          // 14
    " f",          // 15
    "@@ -40,2 +41,1 @@",
    "-x",          // 40
    "-y",          // 41
    "\\ No newline at end of file",
  ].join("\n");
  assert.deepEqual(changedOldLines(patch), [11, 13, 40, 41]);
  assert.deepEqual(changedOldLines("@@ -0,0 +1,2 @@\n+new\n+file"), [], "a new file touches nothing of mine");
  assert.deepEqual(changedOldLines(undefined), []);
});

test("myLines counts lines in blame ranges I authored", () => {
  const ranges = [{ start: 1, end: 12, logins: ["Ana"] }, { start: 13, end: 50, logins: ["bob"] }];
  assert.equal(myLines(ranges, [11, 13, 40], "ana"), 1);
  assert.equal(myLines(ranges, [11, 12], "bob"), 0);
});
