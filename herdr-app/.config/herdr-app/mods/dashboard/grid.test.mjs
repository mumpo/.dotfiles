import test from "node:test";
import assert from "node:assert/strict";
import { firstWidget, grid, neighbour } from "./kit/grid.js";

const w = (widget, size) => ({ type: "block", content: { mod: "dashboard", props: { widget } }, ...(size ? { size } : {}) });
const col = (...children) => ({ type: "column", children });
const body = (...children) => ({ id: "dashboard-body", type: "row", children });

// | a | c |
// |   | d |
// | b | e |  (b is the bottom third of the left column, c/d/e a third each)
const layout = body(col(w("a", { weight: 2 }), w("b")), col(w("c"), w("d"), w("e")));

test("columns of widgets with their spans", () => {
  assert.deepEqual(grid(layout).map((c) => c.map((x) => x.id)), [["a", "b"], ["c", "d", "e"]]);
  assert.equal(firstWidget(layout), "a");
});

test("up and down stay in the column; edges go nowhere", () => {
  assert.equal(neighbour(layout, "a", "down"), "b");
  assert.equal(neighbour(layout, "d", "up"), "c");
  assert.equal(neighbour(layout, "a", "up"), null);
  assert.equal(neighbour(layout, "e", "down"), null);
  assert.equal(neighbour(layout, "a", "left"), null);
  assert.equal(neighbour(layout, "c", "right"), null);
});

test("left and right go to the widget overlapping the most", () => {
  assert.equal(neighbour(layout, "b", "right"), "e");
  assert.equal(neighbour(layout, "c", "left"), "a");
  assert.equal(neighbour(layout, "d", "left"), "a");
  assert.equal(neighbour(layout, "e", "left"), "b");
});

test("hidden nodes and other mods are skipped; a lone block is a column", () => {
  const b = body(w("a"), { ...col(w("x")), hidden: true }, col({ type: "block", content: { mod: "other" } }, w("c")));
  assert.equal(neighbour(b, "a", "right"), "c");
  assert.equal(neighbour(b, "c", "up"), null);
});
