// The Needs your attention widget's cards. Pure: no herdr imports, so node:test can load it.
//
// doc:  { items: [card], dismissed: { <pr card id>: <head_oid> } }
//       The array order is the display order; groups are views over it.
// card: { id, kind, date: "YYYY-MM-DD", done, created_at, done_at }, and by kind:
//       todo: title, notes?
//       pr:   id "pr:<owner>/<repo>#<n>", seen, pr: the prs-review job's entry. Never done:
//             it goes when the job stops listing it (merged, closed, reviewed) or is dismissed.
// Every change returns a new doc and leaves its input untouched.

const KEEP_DONE_DAYS = 30;

const pad = (n) => String(n).padStart(2, "0");

export function localDay(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const parseDay = (day) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d);
};

export function addDays(day, n) {
  const d = parseDay(day);
  d.setDate(d.getDate() + n);
  return localDay(d.getTime());
}

// The Monday after `day` (a week ahead when `day` is a Monday).
export function nextMonday(day) {
  const weekday = parseDay(day).getDay();
  return addDays(day, ((8 - weekday) % 7) || 7);
}

export const weekday = (day) => parseDay(day).getDay();

const items = (doc) => doc?.items ?? [];
const withItems = (doc, next) => ({ ...(doc ?? {}), items: next });
export const isTodo = (i) => (i?.kind ?? "todo") === "todo";
export const isPr = (i) => i?.kind === "pr";

// today:    open items due today or earlier (past days roll in), then items done today.
// upcoming: open items due later, by date, then by array order.
// Items done on earlier days are hidden.
export function groups(doc, today) {
  const all = items(doc);
  const open = all.filter(i => !i.done && i.date <= today);
  const doneToday = all.filter(i => i.done && i.done_at != null && localDay(i.done_at) === today);
  const upcoming = all.map((item, index) => ({ item, index }))
    .filter(({ item }) => !item.done && item.date > today)
    .sort((a, b) => (a.item.date < b.item.date ? -1 : a.item.date > b.item.date ? 1 : a.index - b.index))
    .map(({ item }) => item);
  return { today: [...open, ...doneToday], upcoming };
}

// Which group an item is shown in, and that group's visible order.
function groupOf(doc, id, today) {
  const g = groups(doc, today);
  if (g.today.some(i => i.id === id)) return g.today;
  if (g.upcoming.some(i => i.id === id)) return g.upcoming;
  return null;
}

export function newId(now = Date.now()) {
  return now.toString(36) + Math.random().toString(36).slice(2, 6);
}

export function add(doc, title, today, now = Date.now(), id = newId(now)) {
  const text = title.trim();
  if (!text) return doc;
  const item = { id, kind: "todo", title: text, date: today, done: false, created_at: now, done_at: null };
  // Before the first item done today, so a new task lands at the end of the open ones.
  const all = items(doc);
  const at = all.findIndex(i => i.done && i.done_at != null && localDay(i.done_at) === today);
  const next = [...all];
  next.splice(at < 0 ? next.length : at, 0, item);
  return withItems(doc, next);
}

export function toggle(doc, id, now = Date.now()) {
  if (!isTodo(items(doc).find(i => i.id === id))) return doc;
  return withItems(doc, items(doc).map(i => (i.id !== id ? i
    : i.done ? { ...i, done: false, done_at: null } : { ...i, done: true, done_at: now })));
}

export function rename(doc, id, title) {
  const text = title.trim();
  if (!text) return doc;
  return withItems(doc, items(doc).map(i => (i.id === id && isTodo(i) ? { ...i, title: text } : i)));
}

// Free-form context: links, steps, what was decided. Empty notes drop the field.
export function setNotes(doc, id, notes) {
  return withItems(doc, items(doc).map(i => {
    if (i.id !== id || !isTodo(i)) return i;
    const { notes: _old, ...rest } = i;
    return notes.trim() ? { ...rest, notes } : rest;
  }));
}

export function remove(doc, id) {
  return withItems(doc, items(doc).filter(i => i.id !== id));
}

// Moves the item to `date`, after the items already on that date.
export function schedule(doc, id, date) {
  const all = items(doc);
  const item = all.find(i => i.id === id);
  if (!item) return doc;
  const rest = all.filter(i => i.id !== id);
  let at = rest.length;
  for (let k = rest.length - 1; k >= 0; k--) {
    if (rest[k].date === date) { at = k + 1; break; }
  }
  rest.splice(at, 0, { ...item, date, done: false, done_at: null });
  return withItems(doc, rest);
}

// Moves the item to position `to` within its group's visible order. Hidden items
// and the other group keep their places: the item is put next to its new
// neighbour in the full array. In Upcoming, the item takes its new neighbour's
// date so the group's date order holds.
export function moveTo(doc, id, to, today) {
  const group = groupOf(doc, id, today);
  if (!group) return doc;
  const item = group.find(i => i.id === id);
  // An open item stays above the done ones, and a done one below the open ones.
  const sameKind = group.filter(i => i.done === item.done);
  const kindFrom = sameKind.findIndex(i => i.id === id);
  const kindTo = Math.max(0, Math.min(sameKind.length - 1, to - group.indexOf(sameKind[0])));
  if (kindTo === kindFrom) return doc;
  const neighbour = sameKind[kindTo];
  const moved = item.date > today && !item.done ? { ...item, date: neighbour.date } : item;
  const rest = items(doc).filter(i => i.id !== id);
  const at = rest.findIndex(i => i.id === neighbour.id);
  rest.splice(kindTo > kindFrom ? at + 1 : at, 0, moved);
  return withItems(doc, rest);
}

export function move(doc, id, delta, today) {
  const group = groupOf(doc, id, today);
  if (!group) return doc;
  return moveTo(doc, id, group.findIndex(i => i.id === id) + delta, today);
}

export function prune(doc, now = Date.now()) {
  const cutoff = now - KEEP_DONE_DAYS * 86_400_000;
  return withItems(doc, items(doc).filter(i => !isTodo(i) || !i.done || (i.done_at ?? now) >= cutoff));
}

// ---- PR cards ---------------------------------------------------------------

export const prCardId = (pr) => `pr:${pr.id}`;

// The job's latest list (ranked, above the threshold) applied to the doc:
// - cards it no longer lists go (merged, closed, reviewed, request withdrawn);
// - the rest take its fresh data, keeping their place, date and seen;
// - new ones go to the top, by score, unseen, unless dismissed at the same commit.
// Returns `doc` itself when nothing changes, so callers can skip the write.
export function reconcilePrs(doc, prs, today, now = Date.now()) {
  const byId = new Map(prs.map(pr => [prCardId(pr), pr]));
  const dismissed = doc?.dismissed ?? {};
  let changed = false;
  const kept = [];
  for (const i of items(doc)) {
    if (!isPr(i)) { kept.push(i); continue; }
    const pr = byId.get(i.id);
    if (!pr) { changed = true; continue; }
    if (JSON.stringify(i.pr) === JSON.stringify(pr)) kept.push(i);
    else { changed = true; kept.push({ ...i, pr }); }
  }
  const present = new Set(kept.map(i => i.id));
  // A dismissal holds until the PR gets a new commit.
  const stillDismissed = ([id, oid]) => byId.get(id)?.head_oid === oid;
  const nextDismissed = Object.fromEntries(Object.entries(dismissed).filter(stillDismissed));
  if (Object.keys(nextDismissed).length !== Object.keys(dismissed).length) changed = true;
  const fresh = prs
    .filter(pr => !present.has(prCardId(pr)) && !(prCardId(pr) in nextDismissed))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    .map(pr => ({ id: prCardId(pr), kind: "pr", date: today, done: false, created_at: now, done_at: null, seen: false, pr }));
  if (fresh.length) changed = true;
  if (!changed) return doc;
  return { ...(doc ?? {}), items: [...fresh, ...kept], dismissed: nextDismissed };
}

export function markSeen(doc, id) {
  const item = items(doc).find(i => i.id === id);
  if (!isPr(item) || item.seen) return doc;
  return withItems(doc, items(doc).map(i => (i.id === id ? { ...i, seen: true } : i)));
}

// Removes a PR card until the PR gets a new commit.
export function dismiss(doc, id) {
  const item = items(doc).find(i => i.id === id);
  if (!isPr(item)) return remove(doc, id);
  return { ...withItems(doc, items(doc).filter(i => i.id !== id)), dismissed: { ...(doc?.dismissed ?? {}), [id]: item.pr.head_oid } };
}

// PR cards not opened yet: the count on the Dashboard icon.
export const unseen = (doc) => items(doc).filter(i => isPr(i) && !i.seen).length;
