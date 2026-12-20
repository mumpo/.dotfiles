import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNumstat, parseNameStatus, parsePatch, pairRows, gapBefore, gapAfter, contextRows, fingerprint } from "./diff.js";
import { formatComments } from "./format.js";
import { byteCol, clampCol, firstChange, nearestAt, otherSide, resolve, step, stops, walk } from "./cursor.js";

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

// Items as main.js builds them: per file a header, then rows (and folds).
function page(files, split) {
  const items = [];
  files.forEach((f, fi) => {
    items.push({ kind: "header", f: { path: f.path }, fi });
    if (f.closed) return;
    if (f.fold) items.push({ kind: "hunk", fi, hi: 0, hidden: 10 });
    if (split) for (const p of pairRows(f.rows)) items.push({ kind: "pair", fi, l: p.l, r: p.r });
    else for (const row of f.rows) items.push({ kind: "line", fi, row });
    if (f.tail) items.push({ kind: "tail", fi, hidden: 5 });
  });
  items.forEach((it, i) => { it.i = i; });
  return items;
}

const A = { path: "a.js", fold: true, tail: true, rows: [
  { k: "ctx", o: 11, n: 11, text: "keep" },
  { k: "del", o: 12, n: null, text: "gone" },
  { k: "add", o: null, n: 12, text: "new one" },
  { k: "add", o: null, n: 13, text: "new two" },
] };
const B = { path: "b.js", rows: [{ k: "add", o: null, n: 1, text: "\tx" }] };
const C = { path: "c.js", closed: true };

test("stops: lines, whole folds, a collapsed file's header", () => {
  const files = stops(page([A, B, C], false));
  assert.deepEqual(files[0].list.map((s) => s.key), ["fold:0", "n:11", "o:12", "n:12", "n:13", "fold:tail"]);
  assert.deepEqual(files[2].list.map((s) => s.key), ["head"]);
  assert.equal(firstChange(files[0]).key, "o:12");
});

test("split: j walks one side, skipping padding, folds included", () => {
  const files = stops(page([A, B], true));
  assert.deepEqual(walk(files[0], "old", true).map((s) => s.key), ["fold:0", "o:11", "o:12", "fold:tail"]);
  assert.deepEqual(walk(files[0], "new", true).map((s) => s.key), ["fold:0", "n:11", "n:12", "n:13", "fold:tail"]);
  // b.js has no old lines: the walk falls back to what's there.
  assert.deepEqual(walk(files[1], "old", true).map((s) => s.key), ["n:1"]);
});

test("step crosses files both ways and stops at the ends", () => {
  const files = stops(page([A, B, C], false));
  const last = { fileIdx: 0, stop: files[0].list.at(-1) };
  assert.equal(step(files, last, "new", false, 1).stop.key, "n:1");
  const b = { fileIdx: 1, stop: files[1].list[0] };
  assert.equal(step(files, b, "new", false, -1).stop.key, "fold:tail");
  assert.equal(step(files, b, "new", false, 1).stop.key, "head");
  assert.equal(step(files, { fileIdx: 0, stop: files[0].list[0] }, "new", false, -1), null);
});

test("otherSide: the same row's half, else the nearest line there", () => {
  const files = stops(page([A], true));
  const o12 = files[0].list.find((s) => s.key === "o:12");
  assert.equal(otherSide(files[0], o12, "new").key, "n:12");
  const n13 = files[0].list.find((s) => s.key === "n:13");
  assert.equal(otherSide(files[0], n13, "old").key, "o:12");
  assert.equal(otherSide(stops(page([B], true))[0], { i: 1 }, "old"), null);
});

test("resolve survives a split/unified switch", () => {
  const split = stops(page([A], true));
  const unified = stops(page([A], false));
  const o11 = split[0].list.find((s) => s.key === "o:11");
  assert.equal(resolve(unified, { path: "a.js", key: o11.key, i: o11.i }).stop.key, "n:11");
  assert.equal(resolve(unified, { path: "gone.js", key: "n:1", i: 0 }).fileIdx, 0);
});

test("nearestAt picks the stop nearest a page offset", () => {
  const files = stops(page([A, B], false));
  const offsets = Array.from({ length: 20 }, (_, i) => i * 20);
  assert.equal(nearestAt(files, "new", false, offsets, 9 * 20).stop.key, "n:1");
});

test("columns: clamped, and as nvim bytes", () => {
  assert.equal(clampCol("abc", 10), 2);
  assert.equal(clampCol("", 4), 0);
  assert.equal(byteCol("\tx", 0), 0);
  assert.equal(byteCol("\tx", 3), 0);
  assert.equal(byteCol("\tx", 4), 1);
  assert.equal(byteCol("é\tx", 4), 3);
});

test("search: vim magic patterns as RegExps", async () => {
  const { compile, findIn } = await import("./search.js");
  const hits = (p, text) => findIn(compile(p), text).map((m) => text.substr(m.col, m.len));
  assert.equal(compile(""), null);
  assert.deepEqual(hits("foo", "foo Foo foo"), ["foo", "foo"]);
  assert.deepEqual(hits("\\cfoo", "foo Foo"), ["foo", "Foo"]);
  assert.deepEqual(hits("a+b", "aab a+b"), ["a+b"]);
  assert.deepEqual(hits("a\\+b", "aab a+b"), ["aab"]);
  assert.deepEqual(hits("f(x)", "f(x) fx"), ["f(x)"]);
  assert.deepEqual(hits("\\(ab\\)\\+", "ababc"), ["abab"]);
  assert.deepEqual(hits("\\<is\\>", "this is"), ["is"]);
  assert.deepEqual(hits("\\v(ab)+", "ababc"), ["abab"]);
  assert.deepEqual(hits("a.c", "abc a.c"), ["abc", "a.c"]);
  assert.deepEqual(hits("^x", "x x"), ["x"]);
  assert.deepEqual(hits("x*", "axx"), ["xx"]);
  assert.deepEqual(hits("[", "a[b"), ["["]);
});

test("search: matches in page order, n / N wrap", async () => {
  const { compile, matchItems, nextMatch } = await import("./search.js");
  const items = [
    { kind: "header", i: 0 },
    { kind: "pair", i: 1, l: { k: "del", text: "foo bar" }, r: { k: "add", text: "bar foo" } },
    { kind: "line", i: 2, row: { k: "del", text: "foo" } },
  ];
  const ms = matchItems(items, compile("foo"), (r) => r.text);
  assert.deepEqual(ms.map((m) => [m.i, m.side, m.col]), [[1, "old", 0], [1, "new", 4], [2, "old", 0]]);
  assert.deepEqual(nextMatch(ms, { i: 1, side: "old", col: 0 }, 1).index, 1);
  assert.deepEqual(nextMatch(ms, { i: 0, side: null, col: -1 }, 1).index, 0);
  assert.equal(nextMatch(ms, { i: 2, side: "old", col: 0 }, 1).wrapped, true);
  assert.deepEqual(nextMatch(ms, { i: 1, side: "old", col: 0 }, -1), { match: ms[2], index: 2, wrapped: true });
  assert.equal(nextMatch(ms, { i: 2, side: "old", col: 0 }, -1).index, 1);
  assert.equal(nextMatch([], { i: 0, side: null, col: 0 }, 1), null);
});

test("search: spans cut at matches, the one under the caret current", async () => {
  const { markSpans } = await import("./search.js");
  const { sliceSpans } = await import("./diff.js");
  const spans = [["const ", "#k"], ["foo", null], [" = foo", "#p"]];
  const marked = markSpans(spans, [{ col: 6, len: 3 }, { col: 12, len: 3 }], 13);
  assert.deepEqual(marked, [["const ", "#k", null], ["foo", null, "match"], [" = ", "#p", null], ["foo", "#p", "current"]]);
  assert.deepEqual(sliceSpans(marked, 7, 13), [["oo", null, "match"], [" = ", "#p", null], ["f", "#p", "current"]]);
  assert.equal(markSpans(spans, []), spans);
});

test("edit: text round trips, CRLF and a missing final newline kept", async () => {
  const { fromText, toText } = await import("./edit.js");
  for (const text of ["a\nb\n", "a\nb", "a\r\nb\r\n", "", "\n"]) assert.equal(toText(fromText(text)), text);
  assert.deepEqual(fromText("a\r\nb\r\n"), { lines: ["a", "b"], eol: "\r\n", finalNewline: true });
});

test("edit: display columns and raw indexes with tabs and wide units", async () => {
  const { rawIndex, displayCol } = await import("./edit.js");
  assert.equal(rawIndex("\tx", 0), 0);
  assert.equal(rawIndex("\tx", 3), 0);
  assert.equal(rawIndex("\tx", 4), 1);
  assert.equal(rawIndex("abc", 9), 3);
  assert.equal(displayCol("\tx", 1), 4);
  assert.equal(displayCol("ab\tc", 3), 4);
  assert.equal(displayCol("a😀b", 3), 3);
});

test("edit: word motions", async () => {
  const { wordFwd, wordBack, wordEnd, firstNonBlank } = await import("./edit.js");
  const s = "foo.bar  baz";
  assert.equal(wordFwd(s, 0), 3);
  assert.equal(wordFwd(s, 3), 4);
  assert.equal(wordFwd(s, 4), 9);
  assert.equal(wordFwd(s, 9), null);
  assert.equal(wordEnd(s, 0), 2);
  assert.equal(wordEnd(s, 2), 3);
  assert.equal(wordBack(s, 9), 4);
  assert.equal(wordBack(s, 4), 3);
  assert.equal(wordBack(s, 0), null);
  assert.equal(firstNonBlank("   x"), 3);
  assert.equal(firstNonBlank("   "), 2);
});

test("edit: type, split with indent, backspace and join", async () => {
  const { typeText, newline, backspace, indentUnit } = await import("./edit.js");
  let r = typeText(["ab"], 0, 1, "XY");
  assert.deepEqual([r.lines, r.idx], [["aXYb"], 3]);
  r = newline(["  foo bar"], 0, 5);
  assert.deepEqual([r.lines, r.line, r.idx], [["  foo", "   bar"], 1, 2]);
  r = backspace(["a", "b"], 1, 0);
  assert.deepEqual([r.lines, r.line, r.idx], [["ab"], 0, 1]);
  assert.equal(backspace(["a"], 0, 0), null);
  assert.equal(backspace(["a😀"], 0, 3).lines[0], "a");
  assert.equal(indentUnit(["x", "    y", "      z"]), "    ");
  assert.equal(indentUnit(["x", "\ty"]), "\t");
});

test("edit: delete, yank and put lines and characters", async () => {
  const { deleteLines, deleteChars, yankChars, putLines, putChars, openLine } = await import("./edit.js");
  let r = deleteLines(["a", "b", "c"], 2, 2);
  assert.deepEqual([r.lines, r.line, r.removed], [["a", "b"], 1, ["c"]]);
  assert.deepEqual(deleteLines(["a"], 0, 0).lines, [""]);
  r = deleteChars(["abcdef"], { line: 0, idx: 1 }, { line: 0, idx: 3 });
  assert.deepEqual([r.lines, r.removed, r.idx], [["aef"], "bcd", 1]);
  // an end past the line's last character takes the line break
  r = deleteChars(["ab", "cd"], { line: 0, idx: 1 }, { line: 0, idx: 2 });
  assert.deepEqual([r.lines, r.removed], [["acd"], "b\n"]);
  assert.equal(yankChars(["abc", "def", "ghi"], { line: 0, idx: 1 }, { line: 2, idx: 0 }), "bc\ndef\ng");
  r = putLines(["a", "b"], 0, ["x", "y"], false);
  assert.deepEqual([r.lines, r.line], [["a", "x", "y", "b"], 1]);
  r = putChars(["abc"], 0, 0, "ZZ", false);
  assert.deepEqual([r.lines, r.idx], [["aZZbc"], 2]);
  r = putChars(["abc"], 0, 1, "p\nq", true);
  assert.deepEqual([r.lines, r.line, r.idx], [["ap", "qbc"], 0, 1]);
  r = openLine(["  a", "b"], 0, true);
  assert.deepEqual([r.lines, r.line, r.idx], [["  a", "  ", "b"], 1, 2]);
});

test("edit: colors follow an edit, changed lines plain", async () => {
  const { realign } = await import("./edit.js");
  const hl = [[["a", "#1"]], [["b", "#2"]], [["c", "#3"]]];
  assert.deepEqual(realign(hl, ["a", "b", "x", "c"]), [[["a", "#1"]], [["b", "#2"]], [["x", null]], [["c", "#3"]]]);
  assert.deepEqual(realign(hl, ["a", "c"]), [[["a", "#1"]], [["c", "#3"]]]);
  assert.deepEqual(realign(hl, ["a", "B", "c"]), [[["a", "#1"]], [["B", null]], [["c", "#3"]]]);
});

test("file tree: folders first, single-folder chains joined, folds hide children", async () => {
  const { fileTree, treeRows } = await import("./tree.js");
  const files = ["src/app/main.js", "src/app/util/a.js", "README.md", "src/b.js", "docs/guide/x.md"].map((path) => ({ path }));
  const rows = (folded) => treeRows(fileTree(files), new Set(folded)).map((r) => `${"  ".repeat(r.depth)}${r.name}`);
  assert.deepEqual(rows([]), ["docs/guide", "  x.md", "src", "  app", "    util", "      a.js", "    main.js", "  b.js", "README.md"]);
  assert.deepEqual(rows(["src/app"]), ["docs/guide", "  x.md", "src", "  app", "  b.js", "README.md"]);
});

test("file tree order: the diff lists files as the tree shows them", async () => {
  const { treeOrder } = await import("./tree.js");
  const files = ["src/app/main.js", "src/app/util/a.js", "README.md", "src/b.js", "docs/guide/x.md"].map((path) => ({ path }));
  assert.deepEqual(treeOrder(files).map((f) => f.path), ["docs/guide/x.md", "src/app/util/a.js", "src/app/main.js", "src/b.js", "README.md"]);
});
