// Which widget has the keyboard: always one, drawn with an accent border, as a
// focused pane is in Spaces. ctrl+h/j/k/l (pane-nav, while the Dashboard is
// current) send every copy "left", "down", ...; the focused widget's copy picks its neighbour
// (kit/grid.js), and the copy picked takes the keyboard.
//
// A view widget focuses its own handle: it registers how under the `slot` its
// copy gives it in props (module code is shared by the copies of a mod).

import { layout, setShared, shared } from "herdr";
import { findBody, firstWidget, hasWidget, neighbour } from "./grid.js";

const KEY = "dashboard.focus";
const takers = new Map();

export const DIRECTIONS = ["left", "down", "up", "right"];
export const onFocus = (slot, take) => { if (slot) takers.set(slot, take); };
export const focusSlot = (slot) => takers.get(slot)?.();

// A stored widget the layout no longer places (renamed, removed) gives way to the first.
export function focusedWidget() {
  const body = findBody(layout());
  const id = shared(KEY);
  return id && hasWidget(body, id) ? id : firstWidget(body);
}
export const pick = (id) => { if (id && shared(KEY) !== id) setShared(KEY, id); };
export const step = (id, direction) => pick(neighbour(findBody(layout()), id, direction));
