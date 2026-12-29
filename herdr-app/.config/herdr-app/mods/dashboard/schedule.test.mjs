import test from "node:test";
import assert from "node:assert/strict";
import { parseDuration, lastSlot, nextSlot, nextDue, isDue, backoff, BACKOFF_MAX } from "./kit/schedule.js";

const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // December 2026: the 28th is a Monday
const MIN = 60_000;

test("parseDuration", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("5m"), 5 * MIN);
  assert.equal(parseDuration("1.5h"), 90 * MIN);
  assert.equal(parseDuration(1234), 1234);
  assert.equal(parseDuration(undefined), null);
  assert.throws(() => parseDuration("soon"));
});

test("every: due when the data is older than the interval", () => {
  const job = { every: "5m" };
  assert.ok(isDue(job, null, at(28, 10)));
  assert.ok(!isDue(job, { fetched_at: at(28, 10) }, at(28, 10, 4)));
  assert.ok(isDue(job, { fetched_at: at(28, 10) }, at(28, 10, 5)));
});

test("at: a slot is due once, then waits for the next", () => {
  const job = { at: ["09:00", "13:00"] };
  assert.ok(isDue(job, { fetched_at: at(28, 8) }, at(28, 9, 1)));
  assert.ok(!isDue(job, { fetched_at: at(28, 9, 1) }, at(28, 12, 59)));
  assert.equal(nextDue(job, { fetched_at: at(28, 9, 1) }, at(28, 10)), at(28, 13));
});

test("at: a slot missed while the app was closed runs on open", () => {
  const job = { at: ["09:00"] };
  assert.ok(isDue(job, { fetched_at: at(27, 9) }, at(28, 9, 40)));
});

test("at: first run is due immediately", () => {
  assert.ok(isDue({ at: ["09:00"] }, null, at(28, 7)));
});

test("weekdays: Saturday and Sunday are skipped, across midnight", () => {
  const job = { at: ["09:00"], days: "weekdays" };
  // Saturday Jan 2 2027 10:00: last slot is Friday Jan 1 09:00.
  const saturday = new Date(2027, 0, 2, 10).getTime();
  assert.equal(lastSlot(job, saturday), new Date(2027, 0, 1, 9).getTime());
  assert.equal(nextSlot(job, saturday), new Date(2027, 0, 4, 9).getTime());
  assert.ok(!isDue(job, { fetched_at: new Date(2027, 0, 1, 9, 5).getTime() }, saturday));
  // Late on a weekday, the next slot is tomorrow's.
  assert.equal(nextSlot(job, at(28, 23, 30)), at(29, 9));
});

test("every and at together: whichever comes first", () => {
  const job = { every: "1h", at: ["09:00"] };
  assert.equal(nextDue(job, { fetched_at: at(28, 8, 30) }, at(28, 8, 40)), at(28, 9));
  assert.equal(nextDue(job, { fetched_at: at(28, 9, 10) }, at(28, 9, 20)), at(28, 10, 10));
});

test("no schedule: only by hand", () => {
  assert.equal(nextDue({}, { fetched_at: at(28, 9) }, at(28, 12)), null);
});

test("backoff doubles from a minute and caps at 30", () => {
  assert.equal(backoff(0), 0);
  assert.equal(backoff(1), MIN);
  assert.equal(backoff(3), 4 * MIN);
  assert.equal(backoff(20), BACKOFF_MAX);
  const job = { every: "1m" };
  const state = { fetched_at: at(28, 9), failures: 3, failed_at: at(28, 10) };
  assert.ok(!isDue(job, state, at(28, 10, 3)));
  assert.ok(isDue(job, state, at(28, 10, 4)));
});
