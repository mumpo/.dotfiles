// How much a PR needs my review (pure, tested by rank.test.mjs), for jobs/prs-review.mjs.
// A PR scores from what ties it to me; below THRESHOLD it gets no card.
//
// me: { login, teams: ["org/slug", ...] }
// node: a GraphQL PullRequest as jobs/prs-review.mjs queries it.

export const WEIGHTS = {
  direct: 40,        // review requested from me
  team: 15,          // from one of my teams
  codeowner: 20,     // that request came from CODEOWNERS
  mentioned: 15,     // @me in the description or a comment
  rereview: 30,      // commits since my last review
  myCodeBase: 5,     // it changes lines I last touched (blame), plus one per line
  myCodeMax: 30,
  perDay: 2,         // waiting, per day
  ageMax: 10,
  draft: -25,
  bot: -20,
};
export const THRESHOLD = 20;
// Blame costs API calls: only PRs that could reach the threshold with it get one.
export const BLAME_REACH = WEIGHTS.myCodeMax;

const DAY = 86_400_000;
const lower = (s) => String(s ?? "").toLowerCase();
const BOTS = /\[bot\]$|^(dependabot|renovate|github-actions)/i;

// What ties the PR to me. my_lines comes later, from blame.
export function signals(node, me, now = Date.now()) {
  const login = lower(me.login);
  const teams = new Set((me.teams ?? []).map(lower));
  const requests = node.reviewRequests?.nodes ?? [];
  const isMe = (r) => lower(r.requestedReviewer?.login) === login;
  const isMyTeam = (r) => {
    const t = r.requestedReviewer;
    return t?.slug != null && teams.has(lower(`${t.organization?.login}/${t.slug}`));
  };
  const mine = requests.filter(r => isMe(r) || isMyTeam(r));
  const mention = new RegExp(`(^|[^\\w-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
  const texts = [node.body, ...(node.comments?.nodes ?? []).map(c => c.body)];
  const reviewedAt = node.reviews?.nodes?.at(-1)?.submittedAt ?? null;
  const committedAt = node.commits?.nodes?.at(-1)?.commit?.committedDate ?? null;
  return {
    direct: requests.some(isMe),
    team: requests.some(isMyTeam),
    codeowner: mine.some(r => r.asCodeOwner),
    mentioned: texts.some(t => t && mention.test(t)),
    rereview: Boolean(reviewedAt && committedAt && Date.parse(committedAt) > Date.parse(reviewedAt)),
    reviewed_at: reviewedAt,
    draft: Boolean(node.isDraft),
    bot: BOTS.test(node.author?.login ?? ""),
    age_days: node.createdAt ? Math.max(0, Math.floor((now - Date.parse(node.createdAt)) / DAY)) : 0,
    my_lines: 0,
  };
}

// { score, reasons: [{ key, label }] }, the reasons in the order they weigh.
export function score(s) {
  const W = WEIGHTS;
  const reasons = [];
  let total = 0;
  const add = (key, points, label) => { total += points; if (label) reasons.push({ key, label }); };
  if (s.rereview) add("rereview", W.rereview, "Re-review");
  if (s.direct) add("direct", W.direct, "Requested");
  else if (s.team) add("team", W.team, "Team");
  if (s.codeowner) add("codeowner", W.codeowner, "Codeowner");
  if (s.my_lines > 0) add("mycode", Math.min(W.myCodeMax, W.myCodeBase + s.my_lines), `Your code · ${s.my_lines} ${s.my_lines === 1 ? "line" : "lines"}`);
  if (s.mentioned) add("mentioned", W.mentioned, "Mentioned");
  add("age", Math.min(W.ageMax, W.perDay * (s.age_days ?? 0)));
  if (s.draft) add("draft", W.draft, "Draft");
  if (s.bot) add("bot", W.bot, "Bot");
  return { score: total, reasons };
}

// The old-side lines a unified diff (a file's `patch`) touches: each deleted line,
// and for an insertion with nothing deleted, the line it goes after.
export function changedOldLines(patch) {
  const lines = new Set();
  let old = 0;
  let deleting = false;
  for (const line of String(patch ?? "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) { old = Number(hunk[1]); deleting = false; continue; }
    if (!old && !line.startsWith("@@")) continue;
    if (line.startsWith("-")) { lines.add(old); old++; deleting = true; }
    else if (line.startsWith("+")) { if (!deleting && old > 1) lines.add(old - 1); }
    else if (line.startsWith("\\")) continue;
    else { old++; deleting = false; }
  }
  return [...lines].sort((a, b) => a - b);
}

// How many of `oldLines` fall in blame ranges [{ start, end, logins }] that are mine.
export function myLines(ranges, oldLines, login) {
  const me = lower(login);
  const mine = ranges.filter(r => (r.logins ?? []).some(l => lower(l) === me));
  return oldLines.filter(n => mine.some(r => n >= r.start && n <= r.end)).length;
}
