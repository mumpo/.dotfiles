import test from "node:test";
import assert from "node:assert/strict";
import { add, addDays, dismiss, groups, localDay, markSeen, move, moveTo, nextMonday, prune, reconcilePrs, remove, rename, schedule, setNotes, toggle, unseen } from "./kit/cards.js";

const at = (d, h = 10) => new Date(2026, 11, d, h).getTime(); // December 2026: the 28th is a Monday
const TODAY = "2026-12-29";
const item = (id, date, extra = {}) => ({ id, title: id, date, done: false, created_at: 0, done_at: null, ...extra });
const ids = (list) => list.map(i => i.id);

test("days", () => {
  assert.equal(localDay(at(29)), TODAY);
  assert.equal(addDays(TODAY, 3), "2027-01-01");
  assert.equal(addDays("2027-01-01", -1), "2026-12-31");
  assert.equal(nextMonday(TODAY), "2027-01-04");
  assert.equal(nextMonday("2026-12-28"), "2027-01-04");
  assert.equal(nextMonday("2027-01-03"), "2027-01-04");
});

test("groups: past days roll into today, done today at the end, older done hidden", () => {
  const doc = { items: [
    item("done-today", TODAY, { done: true, done_at: at(29, 9) }),
    item("late", "2026-12-20"),
    item("next-week", "2027-01-04"),
    item("now", TODAY),
    item("done-before", "2026-12-27", { done: true, done_at: at(27) }),
    item("tomorrow", "2026-12-30"),
  ] };
  const g = groups(doc, TODAY);
  assert.deepEqual(ids(g.today), ["late", "now", "done-today"]);
  assert.deepEqual(ids(g.upcoming), ["tomorrow", "next-week"]);
});

test("add puts a task after the open ones and before those done today", () => {
  let doc = { items: [item("a", TODAY), item("b", TODAY, { done: true, done_at: at(29) })] };
  doc = add(doc, "  new  ", TODAY, at(29), "n");
  assert.deepEqual(ids(doc.items), ["a", "n", "b"]);
  assert.equal(doc.items[1].title, "new");
  assert.equal(add(doc, "   ", TODAY), doc);
});

test("toggle completes and reopens", () => {
  let doc = { items: [item("a", TODAY)] };
  doc = toggle(doc, "a", at(29));
  assert.equal(doc.items[0].done, true);
  assert.equal(doc.items[0].done_at, at(29));
  doc = toggle(doc, "a");
  assert.equal(doc.items[0].done, false);
  assert.equal(doc.items[0].done_at, null);
});

test("move stays inside the group and skips hidden items", () => {
  const doc = { items: [
    item("a", TODAY),
    item("hidden", "2026-12-01", { done: true, done_at: at(1) }),
    item("later", "2027-01-04"),
    item("b", TODAY),
    item("c", TODAY),
    item("d", TODAY, { done: true, done_at: at(29) }),
  ] };
  const down = move(doc, "a", 1, TODAY);
  assert.deepEqual(ids(groups(down, TODAY).today), ["b", "a", "c", "d"]);
  assert.deepEqual(ids(down.items), ["hidden", "later", "b", "a", "c", "d"]);
  assert.deepEqual(ids(groups(moveTo(doc, "c", 0, TODAY), TODAY).today), ["c", "a", "b", "d"]);
  // Open items stay above done ones.
  assert.deepEqual(ids(groups(moveTo(doc, "a", 9, TODAY), TODAY).today), ["b", "c", "a", "d"]);
  assert.equal(move(doc, "d", -1, TODAY), doc);
  assert.equal(move(doc, "a", -1, TODAY), doc);
});

test("moving in upcoming takes the neighbour's date", () => {
  const doc = { items: [item("x", "2026-12-30"), item("y", "2027-01-04")] };
  const moved = move(doc, "y", -1, TODAY);
  assert.deepEqual(ids(groups(moved, TODAY).upcoming), ["y", "x"]);
  assert.equal(moved.items.find(i => i.id === "y").date, "2026-12-30");
});

test("schedule moves after the items on that date and reopens", () => {
  const doc = { items: [
    item("a", TODAY),
    item("t1", "2026-12-30"),
    item("b", TODAY, { done: true, done_at: at(29) }),
    item("t2", "2026-12-30"),
    item("c", TODAY),
  ] };
  const next = schedule(doc, "a", "2026-12-30");
  assert.deepEqual(ids(next.items), ["t1", "b", "t2", "a", "c"]);
  assert.deepEqual(ids(groups(next, TODAY).upcoming), ["t1", "t2", "a"]);
  const reopened = schedule(doc, "b", "2027-01-04");
  assert.equal(reopened.items.at(-1).id, "b");
  assert.equal(reopened.items.at(-1).done, false);
});

test("rename and notes", () => {
  let doc = { items: [item("a", TODAY)] };
  assert.equal(rename(doc, "a", "  ").items[0].title, "a");
  doc = rename(doc, "a", " Call Ana ");
  assert.equal(doc.items[0].title, "Call Ana");
  doc = setNotes(doc, "a", "about the release\n- dates");
  assert.equal(doc.items[0].notes, "about the release\n- dates");
  doc = setNotes(doc, "a", "  \n");
  assert.equal("notes" in doc.items[0], false);
});

test("remove and prune", () => {
  const doc = { items: [
    item("old", TODAY, { done: true, done_at: at(29) - 31 * 86_400_000 }),
    item("recent", TODAY, { done: true, done_at: at(28) }),
    item("open", "2026-01-01"),
  ] };
  assert.deepEqual(ids(prune(doc, at(29)).items), ["recent", "open"]);
  assert.deepEqual(ids(remove(doc, "recent").items), ["old", "open"]);
});

// ---- PR cards ---------------------------------------------------------------

const pr = (n, extra = {}) => ({ id: `o/r#${n}`, number: n, title: `PR ${n}`, head_oid: `sha${n}`, score: 50, ...extra });

test("reconcile: new PRs land at the top of Today, by score, unseen", () => {
  let doc = { items: [item("todo", TODAY)] };
  doc = reconcilePrs(doc, [pr(1, { score: 30 }), pr(2, { score: 80 })], TODAY, at(29));
  assert.deepEqual(ids(doc.items), ["pr:o/r#2", "pr:o/r#1", "todo"]);
  assert.deepEqual(ids(groups(doc, TODAY).today), ["pr:o/r#2", "pr:o/r#1", "todo"]);
  assert.equal(doc.items[0].kind, "pr");
  assert.equal(doc.items[0].seen, false);
  assert.equal(doc.items[0].date, TODAY);
  assert.equal(unseen(doc), 2);
});

test("reconcile: existing cards keep their place, date and seen, and take fresh data", () => {
  let doc = reconcilePrs({ items: [item("todo", TODAY)] }, [pr(1), pr(2)], TODAY, at(29));
  doc = moveTo(doc, "pr:o/r#1", 2, TODAY);
  doc = markSeen(doc, "pr:o/r#1");
  doc = schedule(doc, "pr:o/r#2", "2027-01-04");
  const next = reconcilePrs(doc, [pr(1, { title: "renamed" }), pr(2)], TODAY, at(30));
  assert.deepEqual(ids(next.items), ids(doc.items));
  const one = next.items.find(i => i.id === "pr:o/r#1");
  assert.equal(one.pr.title, "renamed");
  assert.equal(one.seen, true);
  assert.equal(next.items.find(i => i.id === "pr:o/r#2").date, "2027-01-04", "a snoozed card stays snoozed");
});

test("reconcile: nothing new returns the same doc", () => {
  const doc = reconcilePrs({ items: [] }, [pr(1)], TODAY, at(29));
  assert.equal(reconcilePrs(doc, [pr(1)], TODAY, at(30)), doc);
  const empty = { items: [item("todo", TODAY)] };
  assert.equal(reconcilePrs(empty, [], TODAY), empty);
});

test("reconcile: cards the job no longer lists go, todos stay", () => {
  const doc = reconcilePrs({ items: [item("todo", TODAY)] }, [pr(1), pr(2)], TODAY, at(29));
  assert.deepEqual(ids(reconcilePrs(doc, [pr(2)], TODAY).items), ["pr:o/r#2", "todo"]);
});

test("dismiss holds until a new commit, then the card comes back unseen", () => {
  let doc = reconcilePrs({ items: [] }, [pr(1)], TODAY, at(29));
  doc = markSeen(doc, "pr:o/r#1");
  doc = dismiss(doc, "pr:o/r#1");
  assert.deepEqual(doc.items, []);
  assert.deepEqual(doc.dismissed, { "pr:o/r#1": "sha1" });
  assert.equal(reconcilePrs(doc, [pr(1)], TODAY), doc);
  const back = reconcilePrs(doc, [pr(1, { head_oid: "sha1b" })], TODAY, at(30));
  assert.deepEqual(ids(back.items), ["pr:o/r#1"]);
  assert.equal(back.items[0].seen, false);
  assert.deepEqual(back.dismissed, {});
  // A dismissed PR the job stops listing is forgotten.
  assert.deepEqual(reconcilePrs(doc, [], TODAY).dismissed, {});
});

test("PR cards: no checkbox, title or notes; seen once", () => {
  const doc = reconcilePrs({ items: [] }, [pr(1)], TODAY, at(29));
  assert.equal(toggle(doc, "pr:o/r#1"), doc);
  assert.equal(rename(doc, "pr:o/r#1", "x").items[0].title, undefined);
  assert.equal(setNotes(doc, "pr:o/r#1", "x").items[0].notes, undefined);
  const seen = markSeen(doc, "pr:o/r#1");
  assert.equal(unseen(seen), 0);
  assert.equal(markSeen(seen, "pr:o/r#1"), seen);
  assert.deepEqual(ids(prune(seen, at(29)).items), ["pr:o/r#1"]);
});
