// The Tasks widget's local todos. Pure: no herdr imports, so node:test can load it.
//
// doc:  { items: [{ id, title, date: "YYYY-MM-DD", done, created_at, done_at, notes? }] }
//       The array order is the display order; groups are views over it.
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
  const item = { id, title: text, date: today, done: false, created_at: now, done_at: null };
  // Before the first item done today, so a new task lands at the end of the open ones.
  const all = items(doc);
  const at = all.findIndex(i => i.done && i.done_at != null && localDay(i.done_at) === today);
  const next = [...all];
  next.splice(at < 0 ? next.length : at, 0, item);
  return withItems(doc, next);
}

export function toggle(doc, id, now = Date.now()) {
  return withItems(doc, items(doc).map(i => (i.id !== id ? i
    : i.done ? { ...i, done: false, done_at: null } : { ...i, done: true, done_at: now })));
}

export function rename(doc, id, title) {
  const text = title.trim();
  if (!text) return doc;
  return withItems(doc, items(doc).map(i => (i.id === id ? { ...i, title: text } : i)));
}

// Free-form context: links, steps, what was decided. Empty notes drop the field.
export function setNotes(doc, id, notes) {
  return withItems(doc, items(doc).map(i => {
    if (i.id !== id) return i;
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
  return withItems(doc, items(doc).filter(i => !i.done || (i.done_at ?? now) >= cutoff));
}
