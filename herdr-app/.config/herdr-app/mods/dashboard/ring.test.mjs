import test from "node:test";
import assert from "node:assert/strict";
import { calMove, dropIndex, listAreas, listMove, listNormal, pageControl, pageMove, pageStart } from "./kit/ring.js";

const groups = { today: [{ id: "a" }, { id: "b" }], upcoming: [{ id: "c" }] };
const areas = listAreas(groups);
const at = (area, id, control = "title") => ({ area, id, control });

test("Tab goes between the add input and the groups, wrapping", () => {
  assert.deepEqual(listMove(areas, { area: "add" }, "tab"), at("today", "a"));
  assert.deepEqual(listMove(areas, at("today", "b", "delete"), "tab"), at("upcoming", "c"));
  assert.deepEqual(listMove(areas, at("upcoming", "c"), "tab"), { area: "add" });
  assert.deepEqual(listMove(areas, { area: "add" }, "backtab"), at("upcoming", "c"));
  assert.deepEqual(listMove(listAreas({ today: [], upcoming: [] }), { area: "add" }, "tab"), { area: "add" }, "nothing but the input");
});

test("up and down run through every row, keeping the control", () => {
  assert.deepEqual(listMove(areas, { area: "add" }, "down"), at("today", "a"));
  assert.deepEqual(listMove(areas, at("today", "b", "schedule"), "down"), at("upcoming", "c", "schedule"));
  assert.deepEqual(listMove(areas, at("upcoming", "c"), "down"), at("upcoming", "c"));
  assert.deepEqual(listMove(areas, at("today", "a"), "up"), { area: "add" });
});

test("left and right walk a row's controls, stopping at the ends", () => {
  assert.deepEqual(listMove(areas, at("today", "a"), "right"), at("today", "a", "schedule"));
  assert.deepEqual(listMove(areas, at("today", "a", "delete"), "right"), at("today", "a", "delete"));
  assert.deepEqual(listMove(areas, at("today", "a", "check"), "left"), at("today", "a", "check"));
  assert.deepEqual(listMove(areas, { area: "add" }, "left"), { area: "add" });
});

test("a row that went falls back to its group's first row, else the input", () => {
  assert.deepEqual(listNormal(areas, at("today", "gone")), at("today", "a"));
  assert.deepEqual(listNormal(areas, at("upcoming", "c")), at("upcoming", "c"));
  assert.deepEqual(listNormal(listAreas({ today: [{ id: "a" }], upcoming: [] }), at("upcoming", "c")), { area: "add" });
  assert.deepEqual(listNormal(areas, at("today", "c")), at("upcoming", "c"), "a row rescheduled into another group");
});

test("the page: Tab between areas, j/k through everything, h past the first control leaves", () => {
  assert.deepEqual(pageMove({ area: "bar", index: 1 }, "tab"), { area: "title", index: 0 });
  assert.deepEqual(pageMove({ area: "notes", index: 0 }, "tab"), { area: "bar", index: 0 });
  assert.deepEqual(pageMove({ area: "title", index: 0 }, "down"), { area: "props", index: 0 });
  assert.deepEqual(pageMove({ area: "props", index: 0 }, "down"), { area: "props", index: 1 });
  assert.deepEqual(pageMove({ area: "props", index: 1 }, "down"), { area: "notes", index: 0 });
  assert.deepEqual(pageMove({ area: "title", index: 0 }, "up"), { area: "bar", index: 0 });
  assert.deepEqual(pageMove({ area: "bar", index: 0 }, "right"), { area: "bar", index: 1 });
  assert.equal(pageMove({ area: "bar", index: 0 }, "left"), null);
  assert.equal(pageMove({ area: "props", index: 1 }, "left"), null);
  assert.equal(pageControl({ area: "props", index: 1 }), "status");
});

test("a PR card's controls: no checkbox, a Review button; the control fits the row moved to", () => {
  const mixed = listAreas({ today: [{ id: "t" }, { id: "p", kind: "pr" }], upcoming: [] });
  assert.deepEqual(listMove(mixed, at("today", "p"), "right"), at("today", "p", "review"));
  assert.deepEqual(listMove(mixed, at("today", "p"), "left"), at("today", "p"));
  assert.deepEqual(listMove(mixed, at("today", "t", "check"), "down"), at("today", "p"), "no checkbox: the title");
  assert.deepEqual(listMove(mixed, at("today", "p", "schedule"), "up"), at("today", "t", "schedule"));
  assert.deepEqual(listNormal(mixed, at("today", "p", "check")), at("today", "p"));
});

test("a PR's page: the bar and Date, starting on Review", () => {
  assert.deepEqual(pageStart("pr"), { area: "bar", index: 1 });
  assert.deepEqual(pageStart("todo"), { area: "title", index: 0 });
  assert.equal(pageControl({ area: "bar", index: 2 }, "pr"), "github");
  assert.deepEqual(pageMove({ area: "bar", index: 3 }, "right", "pr"), { area: "bar", index: 3 });
  assert.deepEqual(pageMove({ area: "bar", index: 1 }, "down", "pr"), { area: "props", index: 0 });
  assert.deepEqual(pageMove({ area: "props", index: 0 }, "tab", "pr"), { area: "bar", index: 0 });
  assert.equal(pageControl({ area: "notes", index: 0 }, "pr"), null);
});

test("dropIndex: a row passes a neighbour once its leading edge crosses the neighbour's middle", () => {
  assert.equal(dropIndex([30, 30, 30], 0, 14), 0);
  assert.equal(dropIndex([30, 30, 30], 0, 16), 1);
  assert.equal(dropIndex([30, 30, 30], 0, 200), 2);
  assert.equal(dropIndex([30, 30, 30], 2, -14), 2);
  assert.equal(dropIndex([30, 30, 30], 2, -16), 1);
  assert.equal(dropIndex([30, 30, 30], 2, -200), 0);
  // A tall PR row below: the todo's bottom (30 + dy) passes its middle (30 + 23) after 23px.
  assert.equal(dropIndex([30, 46, 30], 0, 22), 0);
  assert.equal(dropIndex([30, 46, 30], 0, 24), 1);
});

test("the calendar: Tab switches zones; days move by one and by a week, not into the past", () => {
  const cal = { zone: "grid", quick: 0, day: "2027-01-04" };
  assert.equal(calMove(cal, "right", "2027-01-01").day, "2027-01-05");
  assert.equal(calMove(cal, "down", "2027-01-01").day, "2027-01-11");
  assert.equal(calMove(cal, "up", "2027-01-01").day, "2027-01-01");
  assert.equal(calMove(cal, "tab", "2027-01-01").zone, "quick");
  assert.equal(calMove({ ...cal, zone: "quick" }, "down", "2027-01-01").quick, 1);
  assert.equal(calMove({ ...cal, zone: "quick", quick: 2 }, "down", "2027-01-01").quick, 2);
});
