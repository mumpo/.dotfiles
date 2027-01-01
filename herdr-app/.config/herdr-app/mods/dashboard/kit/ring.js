// The Needs your attention widget's focus ring (pure, tested by ring.test.mjs): which
// control the keys act on, and how they move it. Tab / shift-Tab go between areas,
// up / down (j / k) between items, left / right (h / l) between an item's controls;
// Enter or space activate the control under the ring (widgets/attention.js).

import { addDays } from "./cards.js";

// ---- the list -------------------------------------------------------------
// at: {area: "add"} or {area: "today" | "upcoming", id, control}.

// A card's controls, left to right, by kind: a PR has no checkbox but a Review button.
export const ROW_CONTROLS = {
  todo: ["check", "title", "schedule", "delete"],
  pr: ["title", "review", "schedule", "delete"],
};
const controlsOf = (item) => ROW_CONTROLS[item?.kind] ?? ROW_CONTROLS.todo;

// The add input, then each group with rows: [{area, ids, controls: {id: [...]}}].
export function listAreas(groups) {
  return [{ area: "add", ids: [], controls: {} },
    ...["today", "upcoming"].map((area) => ({
      area,
      ids: groups[area].map((i) => i.id),
      controls: Object.fromEntries(groups[area].map((i) => [i.id, controlsOf(i)])),
    })).filter((a) => a.ids.length)];
}

// `control` if the row has it, else its title.
const row = (areas, area, id, control = "title") => {
  const controls = areas.find((a) => a.area === area)?.controls?.[id] ?? ROW_CONTROLS.todo;
  return { area, id, control: controls.includes(control) ? control : "title" };
};

// `at` made valid for `areas`: a row that has gone falls back to its area's
// first row, else the add input.
export function listNormal(areas, at) {
  if (!at || at.area === "add") return { area: "add" };
  const a = areas.find((x) => x.ids.includes(at.id));
  if (a) return row(areas, a.area, at.id, at.control);
  const same = areas.find((x) => x.area === at.area);
  return same ? row(areas, same.area, same.ids[0]) : { area: "add" };
}

export function listMove(areas, at, move) {
  at = listNormal(areas, at);
  const ai = areas.findIndex((a) => a.area === at.area);
  if (move === "tab" || move === "backtab") {
    const next = areas[(ai + (move === "tab" ? 1 : -1) + areas.length) % areas.length];
    return next.area === "add" ? { area: "add" } : row(areas, next.area, next.ids[0]);
  }
  // Up and down run through the add input and every row, across the groups.
  const flat = [{ area: "add" }, ...areas.flatMap((a) => a.ids.map((id) => row(areas, a.area, id, at.control)))];
  const fi = at.area === "add" ? 0 : flat.findIndex((x) => x.id === at.id);
  if (move === "down") return flat[Math.min(flat.length - 1, fi + 1)];
  if (move === "up") return flat[Math.max(0, fi - 1)];
  if (at.area === "add") return at;
  const controls = areas.find((a) => a.area === at.area).controls[at.id];
  const ci = controls.indexOf(at.control);
  const to = Math.max(0, Math.min(controls.length - 1, ci + (move === "right" ? 1 : -1)));
  return row(areas, at.area, at.id, controls[to]);
}

// Where a dragged row lands, moved `dy` px from row `from`, with rows `heights`
// tall: past each neighbour whose middle its leading edge has crossed.
export function dropIndex(heights, from, dy) {
  const tops = [];
  let y = 0;
  for (const h of heights) { tops.push(y); y += h; }
  const middle = (i) => tops[i] + heights[i] / 2;
  if (dy >= 0) {
    const bottom = tops[from] + heights[from] + dy;
    return from + heights.filter((_, i) => i > from && middle(i) < bottom).length;
  }
  const top = tops[from] + dy;
  return from - heights.filter((_, i) => i < from && middle(i) > top).length;
}

// ---- a card's page --------------------------------------------------------
// at: {area: "bar" | "title" | "props" | "notes", index}. A PR's title isn't
// editable and its description isn't a control, so its page is the bar and Date.

export const PAGE_AREAS = {
  todo: { bar: ["back", "more"], title: ["title"], props: ["date", "status"], notes: ["notes"] },
  pr: { bar: ["back", "review", "github", "more"], props: ["date"] },
};
const areasOf = (kind) => PAGE_AREAS[kind] ?? PAGE_AREAS.todo;

export const pageControl = (at, kind) => areasOf(kind)[at.area]?.[at.index] ?? null;

export const pageStart = (kind) => (areasOf(kind).title ? { area: "title", index: 0 } : { area: "bar", index: 1 });

// The next place, or null for a left that runs out of controls (back to the list).
export function pageMove(at, move, kind) {
  const areas = areasOf(kind);
  const order = Object.keys(areas);
  const ai = order.indexOf(at.area);
  if (move === "tab" || move === "backtab") {
    return { area: order[(ai + (move === "tab" ? 1 : -1) + order.length) % order.length], index: 0 };
  }
  if (move === "left" || move === "right") {
    if (at.area !== "bar") return move === "left" ? null : at;
    const index = at.index + (move === "right" ? 1 : -1);
    if (index < 0) return null;
    return { area: "bar", index: Math.min(index, areas.bar.length - 1) };
  }
  // Up and down run through the bar, the title, each property and the notes.
  const flat = [{ area: "bar", index: at.area === "bar" ? at.index : 0 }, ...order.slice(1).flatMap((area) => areas[area].map((_, index) => ({ area, index })))];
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
