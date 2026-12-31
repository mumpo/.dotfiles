import test from "node:test";
import assert from "node:assert/strict";
import * as g from "./groups.js";

const sp = (...names) => names.map((id) => ({ id, machine: id.startsWith("r") ? "remote" : null }));
// Applies space.move commands as the app does: 1-based, over the whole order.
function apply(spaces, moves) {
  const now = [...spaces];
  for (const m of moves) {
    const from = now.findIndex((s) => s.id === m.id);
    now.splice(m.index - 1, 0, now.splice(from, 1)[0]);
  }
  return now.map((s) => s.id);
}
const view = (spaces, state) => g.entries(spaces, state).map((e) => (e.kind === "space" ? e.space.id : `${e.title}[${e.members.map((s) => s.id).join(",")}]`));
const ids = () => { let n = 0; return () => `g${++n}`; };

test("entries: a group sits at its first member and gathers the rest", () => {
  const state = { groups: { g1: { title: "G" } }, of: { b: "g1", d: "g1" } };
  assert.deepEqual(view(sp("a", "b", "c", "d"), state), ["a", "G[b,d]", "c"]);
});

test("entries: a membership to a missing group counts as ungrouped", () => {
  assert.deepEqual(view(sp("a", "b"), { groups: {}, of: { a: "gone" } }), ["a", "b"]);
});

test("assign: a new group starts where the space is", () => {
  const spaces = sp("a", "b", "c");
  const r = g.assign(spaces, {}, "b", "  Epic  one ", ids());
  assert.deepEqual(r.state.groups.g1, { title: "Epic one", collapsed: false });
  assert.deepEqual(r.moves, []);
  assert.deepEqual(view(spaces, r.state), ["a", "Epic one[b]", "c"]);
});

test("assign: a space leaving a group for a new one lands just below the old group", () => {
  const spaces = sp("a", "b", "c", "d");
  const state = { groups: { g1: { title: "Old" } }, of: { a: "g1", b: "g1", c: "g1" } };
  const r = g.assign(spaces, state, "b", "New", () => "g2");
  const order = apply(spaces, r.moves);
  assert.deepEqual(view(spaces.sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id)), r.state), ["Old[a,c]", "New[b]", "d"]);
});

test("assign: the same title, any case, joins the existing group after its last member", () => {
  const spaces = sp("a", "b", "c", "d");
  const state = { groups: { g1: { title: "Epic" } }, of: { a: "g1", b: "g1" } };
  const r = g.assign(spaces, state, "d", "epic ");
  assert.equal(Object.keys(r.state.groups).length, 1);
  assert.equal(r.state.of.d, "g1");
  assert.deepEqual(apply(spaces, r.moves), ["a", "b", "d", "c"]);
});

test("assign: its own group or an empty title does nothing", () => {
  const state = { groups: { g1: { title: "Epic" } }, of: { a: "g1" } };
  assert.equal(g.assign(sp("a"), state, "a", "EPIC"), null);
  assert.equal(g.assign(sp("a", "b"), state, "b", "   "), null);
});

test("assign: moving the last member out deletes its old group", () => {
  const spaces = sp("a", "b");
  const state = { groups: { g1: { title: "One" }, g2: { title: "Two" } }, of: { a: "g1", b: "g2" } };
  const r = g.assign(spaces, state, "a", "Two");
  assert.deepEqual(Object.keys(r.state.groups), ["g2"]);
  assert.deepEqual(apply(spaces, r.moves), ["b", "a"]);
});

test("assign: groups belong to a machine", () => {
  const spaces = sp("a", "r1", "r2");
  const state = { groups: { g1: { title: "Epic" } }, of: { a: "g1" } };
  const r = g.assign(spaces, state, "r1", "Epic", ids());
  assert.notEqual(r.state.of.r1, "g1");
  assert.deepEqual(r.moves, []);
  assert.deepEqual(g.groupsOn(spaces, state, "remote"), []);
});

test("ungroup: the space lands just below its group", () => {
  const spaces = sp("a", "b", "c", "d");
  const state = { groups: { g1: { title: "G" } }, of: { a: "g1", b: "g1", c: "g1" } };
  const r = g.ungroup(spaces, state, "a");
  assert.equal(r.state.of.a, undefined);
  assert.deepEqual(apply(spaces, r.moves), ["b", "c", "a", "d"]);
  assert.equal(g.ungroup(spaces, state, "d"), null);
});

test("ungroup: the last member leaving deletes the group", () => {
  const r = g.ungroup(sp("a"), { groups: { g1: { title: "G" } }, of: { a: "g1" } }, "a");
  assert.deepEqual(r.state, { groups: {}, of: {} });
  assert.deepEqual(r.moves, []);
});

test("ungroupAll keeps the order", () => {
  const r = g.ungroupAll({ groups: { g1: { title: "G" } }, of: { a: "g1", b: "g1" } }, "g1");
  assert.deepEqual(r, { state: { groups: {}, of: {} }, moves: [] });
});

test("rename refuses another group's title and empty titles", () => {
  const spaces = sp("a", "b");
  const state = { groups: { g1: { title: "One" }, g2: { title: "Two" } }, of: { a: "g1", b: "g2" } };
  assert.match(g.rename(spaces, state, "g1", "two").error, /already/);
  assert.match(g.rename(spaces, state, "g1", " ").error, /title/);
  assert.equal(g.rename(spaces, state, "g1", "ONE").state.groups.g1.title, "ONE");
});

test("setCollapsed", () => {
  const state = { groups: { g1: { title: "G" } }, of: { a: "g1" } };
  assert.equal(g.setCollapsed(state, "g1", true).state.groups.g1.collapsed, true);
  assert.equal(g.setCollapsed(state, "g1", false), null);
});

const S = () => ({ groups: { g1: { title: "G" }, g2: { title: "H", collapsed: true } }, of: { b: "g1", c: "g1", e: "g2" } });
const SP = () => sp("a", "b", "c", "d", "e");
const dropped = (drag, target, state = S()) => {
  const r = g.drop(SP(), state, drag, target);
  return r && view(SP().sort((x, y) => apply(SP(), r.moves).indexOf(x.id) - apply(SP(), r.moves).indexOf(y.id)), r.state);
};

test("drop a space on ungrouped and member cards", () => {
  assert.deepEqual(dropped({ kind: "space", id: "a" }, { kind: "space", id: "d", after: true }), ["G[b,c]", "d", "a", "H[e]"]);
  assert.deepEqual(dropped({ kind: "space", id: "a" }, { kind: "space", id: "c", after: false }), ["G[b,a,c]", "d", "H[e]"]);
  assert.deepEqual(dropped({ kind: "space", id: "b" }, { kind: "space", id: "d", after: false }), ["a", "G[c]", "b", "d", "H[e]"]);
  assert.equal(dropped({ kind: "space", id: "b" }, { kind: "space", id: "b", after: true }), null);
});

test("drop a space on headers and at the end", () => {
  assert.deepEqual(dropped({ kind: "space", id: "d" }, { kind: "header", id: "g1", after: false }), ["a", "d", "G[b,c]", "H[e]"]);
  assert.deepEqual(dropped({ kind: "space", id: "d" }, { kind: "header", id: "g1", after: true }), ["a", "G[d,b,c]", "H[e]"]);
  // Folded: it goes last.
  assert.deepEqual(dropped({ kind: "space", id: "a" }, { kind: "header", id: "g2", after: true }), ["G[b,c]", "d", "H[e,a]"]);
  // The last member leaving: its group is gone.
  assert.deepEqual(dropped({ kind: "space", id: "e" }, { kind: "end" }), ["a", "G[b,c]", "d", "e"]);
  assert.deepEqual(dropped({ kind: "space", id: "b" }, { kind: "end" }), ["a", "G[c]", "d", "H[e]", "b"]);
});

test("drop a group", () => {
  assert.deepEqual(dropped({ kind: "group", id: "g1" }, { kind: "header", id: "g2", after: true }), ["a", "d", "H[e]", "G[b,c]"]);
  assert.deepEqual(dropped({ kind: "group", id: "g2" }, { kind: "space", id: "a", after: false }), ["H[e]", "a", "G[b,c]", "d"]);
  // Onto a member of another group: after that group, never inside it.
  assert.deepEqual(dropped({ kind: "group", id: "g2" }, { kind: "space", id: "b", after: false }), ["a", "G[b,c]", "H[e]", "d"]);
  assert.equal(dropped({ kind: "group", id: "g1" }, { kind: "header", id: "g1", after: true }), null);
  assert.equal(dropped({ kind: "group", id: "g1" }, { kind: "space", id: "c", after: true }), null);
});

test("drop refuses another machine", () => {
  const spaces = sp("a", "r1");
  assert.equal(g.drop(spaces, {}, { kind: "space", id: "a" }, { kind: "space", id: "r1", after: true }), null);
});

test("planMoves reaches the desired order", () => {
  const order = ["a", "b", "c", "d", "e"];
  for (const desired of [["e", "d", "c", "b", "a"], ["b", "c", "a", "d", "e"], order]) {
    assert.deepEqual(apply(order.map((id) => ({ id })), g.planMoves(order, desired)), desired);
  }
});

test("request add: joins by title, else makes a group where the space is", () => {
  const spaces = sp("a", "b", "c");
  const made = g.request(spaces, {}, { op: "add", space: "b", title: " Epic " });
  assert.deepEqual(made.reply, { ok: true, group: "Epic", changed: true });
  assert.deepEqual(made.result.moves, []);
  const joined = g.request(spaces, made.result.state, { op: "add", space: "a", title: "epic" });
  assert.deepEqual(joined.reply, { ok: true, group: "Epic", changed: true });
  assert.deepEqual(apply(spaces, joined.result.moves), ["b", "a", "c"]);
  const again = g.request(spaces, made.result.state, { op: "add", space: "b", title: "EPIC" });
  assert.deepEqual(again, { result: null, reply: { ok: true, group: "Epic", changed: false } });
});

test("request errors", () => {
  const state = { groups: { g1: { title: "G" } }, of: { a: "g1" } };
  const spaces = sp("a", "b");
  for (const [req, error] of [
    [{ op: "add", space: "zz", title: "G" }, /No space/],
    [{ op: "add", space: "b", title: " " }, /title/],
    [{ op: "rm", space: "b" }, /isn't in a group/],
    [{ op: "rename", title: "nope", to: "X" }, /No group/],
    [{ op: "dissolve", title: "nope" }, /No group/],
    [{ op: "explode" }, /Unknown op/],
  ]) {
    const r = g.request(spaces, state, req);
    assert.equal(r.result, null);
    assert.match(r.reply.error, error);
  }
});

test("request rm, rename, dissolve", () => {
  const spaces = sp("a", "b", "c");
  const state = { groups: { g1: { title: "G" }, g2: { title: "H" } }, of: { a: "g1", b: "g1", c: "g2" } };
  assert.deepEqual(apply(spaces, g.request(spaces, state, { op: "rm", space: "a" }).result.moves), ["b", "a", "c"]);
  assert.match(g.request(spaces, state, { op: "rename", title: "g", to: "h" }).reply.error, /already/);
  assert.equal(g.request(spaces, state, { op: "rename", title: "g", to: "Epic" }).result.state.groups.g1.title, "Epic");
  assert.deepEqual(g.request(spaces, state, { op: "dissolve", title: "H" }).result.state, { groups: { g1: { title: "G" } }, of: { a: "g1", b: "g1" } });
});

test("prune forgets closed spaces, not ones still loading", () => {
  const state = { groups: { g1: { title: "G" }, g2: { title: "H" } }, of: { a: "g1", b: "g2" } };
  assert.equal(g.prune(sp("a"), state, new Set(), false), null);
  assert.deepEqual(g.prune(sp("a"), state, new Set(["b"]), false), { groups: { g1: { title: "G" } }, of: { a: "g1" } });
  assert.deepEqual(g.prune([], state, new Set(), true), { groups: {}, of: {} });
});
