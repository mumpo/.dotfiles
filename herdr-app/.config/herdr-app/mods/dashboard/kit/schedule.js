// When a widget's job is due. Pure: no herdr imports, so node:test can load it.
//
// job.every: "90s" | "5m" | "1h" | ms   (data older than this is due)
// job.at:    ["09:00", "13:30"]        (each slot, local time, is due once)
// job.days:  "daily" (default) | "weekdays" | [0..6] (0 = Sunday)
// job.hours: "09:00-19:00"                (local window, end excluded)
//            With `every`, `days` and `hours` make a window: outside it nothing is
//            due, and the first moment back inside it is. `at` slots keep to `days`.
// state:     the cache file: { fetched_at, failures, failed_at } (ms epoch)

const UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDuration(value) {
  if (value == null) return null;
  if (typeof value === "number") return value;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(String(value));
  if (!m) throw new Error(`bad duration: ${value}`);
  return Number(m[1]) * UNITS[m[2]];
}

function allowedDay(days, date) {
  const day = date.getDay();
  if (!days || days === "daily") return true;
  if (days === "weekdays") return day >= 1 && day <= 5;
  if (Array.isArray(days)) return days.includes(day);
  throw new Error(`bad days: ${days}`);
}

function parseSlot(slot) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(slot);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`bad slot: ${slot}`);
  return [Number(m[1]), Number(m[2])];
}

// [from, to] minutes of the day; the whole day without `hours`.
function parseHours(hours) {
  if (!hours) return [0, 24 * 60];
  const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(String(hours));
  if (!m) throw new Error(`bad hours: ${hours}`);
  const [from, to] = [m[1], m[2]].map(s => { const [h, min] = parseSlot(s); return h * 60 + min; });
  if (to <= from) throw new Error(`bad hours: ${hours}`);
  return [from, to];
}

const windowed = (job) => Boolean(job.hours || (job.days && job.every != null));

// The first moment at or after `from` inside the job's window (looking a week ahead), or null.
export function nextWindow(job, from) {
  const [start, end] = parseHours(job.hours);
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = new Date(from);
    day.setDate(day.getDate() + ahead);
    if (!allowedDay(job.days, day)) continue;
    const at = (minutes) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minutes).getTime();
    if (from < at(end)) return Math.max(from, at(start));
  }
  return null;
}

export const inWindow = (job, ms) => nextWindow(job, ms) === ms;

// The latest `at` slot at or before `now`, on an allowed day (looking back a week), or null.
export function lastSlot(job, now) {
  if (!job.at?.length) return null;
  const slots = job.at.map(parseSlot);
  for (let back = 0; back <= 7; back++) {
    const day = new Date(now);
    day.setDate(day.getDate() - back);
    if (!allowedDay(job.days, day)) continue;
    const times = slots
      .map(([h, min]) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, min).getTime())
      .filter(t => t <= now);
    if (times.length) return Math.max(...times);
  }
  return null;
}

// The next `at` slot after `now`, or null.
export function nextSlot(job, now) {
  if (!job.at?.length) return null;
  const slots = job.at.map(parseSlot);
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = new Date(now);
    day.setDate(day.getDate() + ahead);
    if (!allowedDay(job.days, day)) continue;
    const times = slots
      .map(([h, min]) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, min).getTime())
      .filter(t => t > now);
    if (times.length) return Math.min(...times);
  }
  return null;
}

export const BACKOFF_MIN = 60_000;
export const BACKOFF_MAX = 30 * 60_000;

export function backoff(failures) {
  if (!failures) return 0;
  return Math.min(BACKOFF_MAX, BACKOFF_MIN * 2 ** (failures - 1));
}

// When the job should run next (ms epoch); <= now means due. Null: only by hand.
export function nextDue(job, state, now) {
  const fetched = state?.fetched_at ?? null;
  const candidates = [];
  const every = parseDuration(job.every);
  if (every != null) candidates.push(fetched == null ? now : fetched + every);
  if (job.at?.length) {
    const last = lastSlot(job, now);
    // A slot that passed since the last fetch (the app was closed at 09:00) is due now.
    if (last != null && (fetched == null || fetched < last)) candidates.push(now);
    else candidates.push(nextSlot(job, now));
  }
  const due = candidates.filter(t => t != null);
  if (!due.length) return null;
  let at = Math.min(...due);
  if (state?.failures) at = Math.max(at, (state.failed_at ?? 0) + backoff(state.failures));
  // Due in the past but outside the window (the weekend) waits for the window to open.
  if (windowed(job)) {
    const from = Math.max(at, now);
    if (!inWindow(job, from)) return nextWindow(job, from);
  }
  return at;
}

export function isDue(job, state, now) {
  const at = nextDue(job, state, now);
  return at != null && at <= now;
}
