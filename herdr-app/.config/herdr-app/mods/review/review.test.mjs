import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNumstat, parseNameStatus, parsePatch, pairRows, gapBefore, gapAfter, contextRows, fingerprint } from "./diff.js";
import { formatComments } from "./format.js";

test("numstat with renames and binaries", () => {
  const out = "3\t1\ta.js\0-\t-\timg.png\0" + "0\t0\t\0old/b.js\0new/b.js\0";
  assert.deepEqual(parseNumstat(out), [
    { path: "a.js", old: null, add: 3, del: 1, binary: false },
    { path: "img.png", old: null, add: 0, del: 0, binary: true },
    { path: "new/b.js", old: "old/b.js", add: 0, del: 0, binary: false },
  ]);
});

test("name-status", () => {
  const s = parseNameStatus("M\0a.js\0R100\0old.js\0new.js\0D\0gone.js\0");
  assert.equal(s.get("a.js"), "M");
  assert.equal(s.get("new.js"), "R");
  assert.equal(s.get("gone.js"), "D");
});

const PATCH = `diff --git a/x.js b/x.js
index 1111111..2222222 100644
--- a/x.js
+++ b/x.js
@@ -2,4 +2,5 @@ function f() {
 keep
-old one
-old two
+new one
+new two
+new three
 tail
\\ No newline at end of file
@@ -20 +21 @@
-a
+b
`;

test("patch into hunks with line numbers", () => {
  const p = parsePatch(PATCH);
  assert.equal(p.binary, false);
  assert.equal(p.hunks.length, 2);
  const [h] = p.hunks;
  assert.deepEqual([h.oldStart, h.oldLines, h.newStart, h.newLines, h.context], [2, 4, 2, 5, "function f() {"]);
  assert.deepEqual(h.rows.map((r) => [r.k, r.o, r.n]), [
    ["ctx", 2, 2], ["del", 3, null], ["del", 4, null], ["add", null, 3], ["add", null, 4], ["add", null, 5], ["ctx", 5, 6],
  ]);
  assert.deepEqual([p.hunks[1].oldLines, p.hunks[1].newLines], [1, 1]);
});

test("binary patch", () => {
  assert.equal(parsePatch("diff --git a/i b/i\nBinary files a/i and b/i differ\n").binary, true);
});

test("pairs deletions with the additions after them", () => {
  const pairs = pairRows(parsePatch(PATCH).hunks[0].rows);
  assert.deepEqual(pairs.map(({ l, r }) => [l?.o ?? null, r?.n ?? null]), [[2, 2], [3, 3], [4, 4], [null, 5], [5, 6]]);
});

test("gaps between and after hunks", () => {
  const { hunks } = parsePatch(PATCH);
  assert.deepEqual(gapBefore(hunks, 0), { from: 1, to: 1, shift: 0 });
  assert.deepEqual(gapBefore(hunks, 1), { from: 7, to: 20, shift: -1 });
  assert.deepEqual(gapAfter(hunks, 30), { from: 22, to: 30, shift: -1 });
  assert.deepEqual(contextRows(["a", "b", "c"], 2, 3, -1), [{ k: "ctx", o: 1, n: 2, text: "b" }, { k: "ctx", o: 2, n: 3, text: "c" }]);
});

test("fingerprint ignores the index line", () => {
  const other = PATCH.replace("1111111..2222222", "3333333..4444444");
  assert.equal(fingerprint(PATCH), fingerprint(other));
  assert.notEqual(fingerprint(PATCH), fingerprint(PATCH.replace("new two", "new 2")));
});

test("formats comments in file order with quotes", () => {
  const text = formatComments([
    { path: "b.js", side: "new", start: 4, end: 6, text: "rename", quote: "x\ny\nz" },
    { path: "a.js", side: null, start: null, end: null, text: "split this file", quote: "" },
    { path: "b.js", side: "old", start: 2, end: 2, text: "why removed?", quote: "gone" },
  ], { base: "main", head: "Working tree", from: "abc1234", to: null, files: ["a.js", "b.js"] });
  assert.equal(text, [
    "Review comments on Working tree vs main (from abc1234):",
    "a.js (whole file)\nsplit this file",
    "(old) b.js:2\n> gone\nwhy removed?",
    "b.js:4-6\n> x\n> y\n> z\nrename",
  ].join("\n\n"));
});

test("splits a multi-file diff", async () => {
  const { splitPatches } = await import("./diff.js");
  const parts = splitPatches(PATCH + PATCH.replaceAll("x.js", "y.js"));
  assert.equal(parts.length, 2);
  assert.ok(parts[1].startsWith("diff --git a/y.js"));
  assert.equal(parts[0], PATCH);
  assert.deepEqual(splitPatches(""), []);
});

test("wraps at the last space that fits, else mid-word", async () => {
  const { wrapPoints } = await import("./diff.js");
  assert.deepEqual(wrapPoints("short", 10), [0]);
  assert.deepEqual(wrapPoints("aaaa bbbb cccc", 10), [0, 10]);
  assert.deepEqual(wrapPoints("abcdefghijklmnop", 5), [0, 5, 10, 15]);
  assert.deepEqual(wrapPoints("    indented words here", 8), [0, 4, 13, 19]);
});

test("slices colored spans", async () => {
  const { sliceSpans } = await import("./diff.js");
  const spans = [["const", "#c"], [" x = ", null], ["1", "#n"]];
  assert.deepEqual(sliceSpans(spans, 3, 8), [["st", "#c"], [" x ", null]]);
  assert.deepEqual(sliceSpans(spans, 10, 11), [["1", "#n"]]);
});
