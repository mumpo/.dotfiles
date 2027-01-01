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

test("work hours: every runs only on weekdays inside the window", () => {
  const job = { every: "5m", days: "weekdays", hours: "09:00-19:00" };
  const friday = (h, m = 0) => new Date(2027, 0, 1, h, m).getTime();
  const monday9 = new Date(2027, 0, 4, 9).getTime();
  assert.ok(isDue(job, { fetched_at: friday(10) }, friday(10, 5)));
  // Before hours: waits for 09:00, then the stale data is due at once.
  assert.equal(nextDue(job, { fetched_at: at(31, 18, 59) }, friday(8)), friday(9));
  assert.ok(isDue(job, { fetched_at: at(31, 18, 59) }, friday(9)));
  // The end is excluded: 19:00 is after hours, and the weekend waits for Monday.
  assert.ok(isDue(job, { fetched_at: friday(18, 50) }, friday(18, 59)));
  assert.equal(nextDue(job, { fetched_at: friday(18, 56) }, friday(18, 59)), monday9);
  assert.ok(!isDue(job, { fetched_at: friday(18, 50) }, friday(19)));
  const saturday = new Date(2027, 0, 2, 12).getTime();
  assert.ok(!isDue(job, { fetched_at: friday(18, 50) }, saturday));
  assert.equal(nextDue(job, { fetched_at: friday(18, 50) }, saturday), monday9);
  // A first run out of hours waits too.
  assert.equal(nextDue(job, null, saturday), monday9);
});

test("work hours: hours alone apply every day, days alone the whole day", () => {
  const sunday = (h) => new Date(2027, 0, 3, h).getTime();
  assert.ok(isDue({ every: "5m", hours: "09:00-19:00" }, null, sunday(10)));
  assert.equal(nextDue({ every: "5m", hours: "09:00-19:00" }, null, sunday(20)), new Date(2027, 0, 4, 9).getTime());
  assert.equal(nextDue({ every: "5m", days: "weekdays" }, null, sunday(23)), new Date(2027, 0, 4, 0).getTime());
  assert.ok(isDue({ every: "5m", days: "weekdays" }, null, new Date(2027, 0, 4, 2).getTime()));
  assert.throws(() => nextDue({ every: "5m", hours: "19:00-09:00" }, null, sunday(10)));
});

test("work hours: backoff past the window waits for the next one", () => {
  const job = { every: "1m", days: "weekdays", hours: "09:00-19:00" };
  const state = { fetched_at: at(28, 18), failures: 5, failed_at: at(28, 18, 50) };
  assert.equal(nextDue(job, state, at(28, 18, 55)), at(29, 9));
});

test("at with days keeps running a slot missed over the weekend", () => {
  const job = { at: ["09:00"], days: "weekdays" };
  assert.ok(isDue(job, { fetched_at: new Date(2026, 11, 31, 9, 5).getTime() }, new Date(2027, 0, 2, 10).getTime()));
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
