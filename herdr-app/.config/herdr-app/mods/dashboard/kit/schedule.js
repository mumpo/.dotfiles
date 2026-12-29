// When a widget's job is due. Pure: no herdr imports, so node:test can load it.
//
// job.every: "90s" | "5m" | "1h" | ms   (data older than this is due)
// job.at:    ["09:00", "13:30"]        (each slot, local time, is due once)
// job.days:  "daily" (default) | "weekdays" | [0..6] (0 = Sunday), for `at` only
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
  return at;
}

export function isDue(job, state, now) {
  const at = nextDue(job, state, now);
  return at != null && at <= now;
}
