// The Tasks widget's focus ring (pure, tested by ring.test.mjs): which control the
// keys act on, and how they move it. Tab / shift-Tab go between areas, up / down
// (j / k) between items, left / right (h / l) between an item's controls; Enter or
// space activate the control under the ring (tasks.js).

import { addDays } from "./todos.js";

// ---- the list -------------------------------------------------------------
// at: {area: "add"} or {area: "today" | "upcoming", id, control}.

export const ROW_CONTROLS = ["check", "title", "schedule", "delete"];

// The add input, then each group with rows: [{area, ids}].
export function listAreas(groups) {
  return [{ area: "add", ids: [] },
    ...["today", "upcoming"].map((area) => ({ area, ids: groups[area].map((i) => i.id) })).filter((a) => a.ids.length)];
}

const row = (area, id, control = "title") => ({ area, id, control });

// `at` made valid for `areas`: a row that has gone falls back to its area's
// first row, else the add input.
export function listNormal(areas, at) {
  if (!at || at.area === "add") return { area: "add" };
  const a = areas.find((x) => x.ids.includes(at.id));
  if (a) return row(a.area, at.id, ROW_CONTROLS.includes(at.control) ? at.control : "title");
  const same = areas.find((x) => x.area === at.area);
  return same ? row(same.area, same.ids[0]) : { area: "add" };
}

export function listMove(areas, at, move) {
  at = listNormal(areas, at);
  const ai = areas.findIndex((a) => a.area === at.area);
  if (move === "tab" || move === "backtab") {
    const next = areas[(ai + (move === "tab" ? 1 : -1) + areas.length) % areas.length];
    return next.area === "add" ? { area: "add" } : row(next.area, next.ids[0]);
  }
  // Up and down run through the add input and every row, across the groups.
  const flat = [{ area: "add" }, ...areas.flatMap((a) => a.ids.map((id) => row(a.area, id, at.control)))];
  const fi = at.area === "add" ? 0 : flat.findIndex((x) => x.id === at.id);
  if (move === "down") return flat[Math.min(flat.length - 1, fi + 1)];
  if (move === "up") return flat[Math.max(0, fi - 1)];
  if (at.area === "add") return at;
  const ci = ROW_CONTROLS.indexOf(at.control);
  const to = Math.max(0, Math.min(ROW_CONTROLS.length - 1, ci + (move === "right" ? 1 : -1)));
  return row(at.area, at.id, ROW_CONTROLS[to]);
}

// ---- a task's page --------------------------------------------------------
// at: {area: "bar" | "title" | "props" | "notes", index}.

export const PAGE_AREAS = { bar: ["back", "more"], title: ["title"], props: ["date", "status"], notes: ["notes"] };
const ORDER = Object.keys(PAGE_AREAS);

export const pageControl = (at) => PAGE_AREAS[at.area]?.[at.index] ?? null;

// The next place, or null for a left that runs out of controls (back to the list).
export function pageMove(at, move) {
  const ai = ORDER.indexOf(at.area);
  if (move === "tab" || move === "backtab") {
    return { area: ORDER[(ai + (move === "tab" ? 1 : -1) + ORDER.length) % ORDER.length], index: 0 };
  }
  if (move === "left" || move === "right") {
    if (at.area !== "bar") return move === "left" ? null : at;
    const index = at.index + (move === "right" ? 1 : -1);
    if (index < 0) return null;
    return { area: "bar", index: Math.min(index, PAGE_AREAS.bar.length - 1) };
  }
  // Up and down run through the bar, the title, each property and the notes.
  const flat = [{ area: "bar", index: at.area === "bar" ? at.index : 0 }, ...ORDER.slice(1).flatMap((area) => PAGE_AREAS[area].map((_, index) => ({ area, index })))];
  const fi = at.area === "bar" ? 0 : flat.findIndex((x) => x.area === at.area && x.index === at.index);
  return flat[Math.max(0, Math.min(flat.length - 1, fi + (move === "down" ? 1 : -1)))];
}

// ---- the schedule calendar ------------------------------------------------
// cal: {zone: "quick" | "grid", quick (0..2), day}. Days before today can't be picked.

export const QUICK = 3;

export function calMove(cal, move, today) {
  if (move === "tab" || move === "backtab") return { ...cal, zone: cal.zone === "quick" ? "grid" : "quick" };
  if (cal.zone === "quick") {
    if (move !== "up" && move !== "down") return cal;
    return { ...cal, quick: Math.max(0, Math.min(QUICK - 1, cal.quick + (move === "down" ? 1 : -1))) };
  }
  const by = { left: -1, right: 1, up: -7, down: 7 }[move] ?? 0;
  const day = addDays(cal.day, by);
  return { ...cal, day: day < today ? today : day };
}
