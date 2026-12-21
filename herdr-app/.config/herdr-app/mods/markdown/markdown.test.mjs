import { test } from "node:test";
import assert from "node:assert/strict";
import { parse, inlineStops, injectionPoint, renderBlock, renderCell, rowHeight, tableColumns, CARET, FILL } from "./blocks.js";
import { diffLines, merge3, remapOffset } from "./remap.js";
import { formatTable } from "./edit.js";
import { Vim } from "./vim.js";

const visible = (s, a = 0, b = s.length) => inlineStops(s, a, b).map((o) => s[o]).join("");

// Feeds keys: plain characters, or <esc> <cr> <s-cr> <bs> <del> <tab> <s-tab> <c-r> <c-w> <left> <right> <up> <down>.
function keys(v, seq) {
  const names = { esc: "escape", cr: "enter", "s-cr": "shift-enter", bs: "backspace", del: "delete", tab: "tab", "s-tab": "shift-tab", "c-r": "ctrl-r", "c-w": "ctrl-w", "c-u": "ctrl-u", left: "left", right: "right", up: "up", down: "down" };
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === "<") {
      const j = seq.indexOf(">", i);
      if (j > i + 1) { v.key(names[seq.slice(i + 1, j)], null); i = j; continue; }
    }
    const ch = seq[i];
    v.key(ch === " " ? "space" : ch, ch);
  }
  return v;
}

const at = (v) => v.text.slice(v.cur, v.cur + 1);

test("blocks", () => {
  const m = parse("---\na: 1\n---\n# T\n\npara\nmore\n\n- a\n- b\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n```\ncode\n```\n> q\n\n***\n");
  assert.deepEqual(m.blocks.map((b) => b.kind), ["front", "heading", "para", "list", "table", "code", "quote", "hr"]);
  const sx = parse("Title\n=====\n\nx");
  assert.equal(sx.blocks[0].kind, "heading");
  assert.equal(sx.info[1].nav, false);
});

test("inline stops hide markup", () => {
  assert.equal(visible("a **b** _c_ `d` [e](http://f) ![g](h.png) \\* &amp; <http://x.y>"), "a b c d e g * & http://x.y");
  assert.equal(visible("snake_case_name"), "snake_case_name");
  assert.equal(visible("~~gone~~ 2*3"), "gone 2*3");
});

test("table cells and stops", () => {
  const m = parse("| a | b \\| c |\n|---|---|\n|  | x |\n");
  const row = m.info[0].cells.map((c) => c.stops.map((o) => m.text[o]).join(""));
  assert.deepEqual(row, ["a", "b | c"]);
  assert.equal(m.info[1].nav, false);
  const empty = m.info[2].cells[0];
  assert.equal(empty.stops.length, 0);
  assert.equal(m.text.slice(empty.ins - 2, empty.ins), "| ");
});

test("caret injection stays outside emphasis", () => {
  const s = "x **bold** y";
  assert.equal(injectionPoint(s, 4), 2);
  assert.equal(injectionPoint(s, 8), 10);
  const m = parse(s);
  const r = renderBlock(m, 0, { at: 4, glyph: CARET });
  assert.equal(r.text, "x " + CARET + "**bold** y");
  assert.equal(r.toRender(5), 6);
});

test("motions", () => {
  const v = new Vim("# Head\n\nOne **two** three\n\n- item\n");
  assert.equal(at(v), "H");
  keys(v, "j");
  assert.equal(at(v), "O");
  keys(v, "w");
  assert.equal(at(v), "t");
  keys(v, "e");
  assert.equal(at(v), "o");
  keys(v, "$");
  assert.equal(at(v), "e");
  keys(v, "j");
  assert.equal(at(v), "m");
  keys(v, "gg");
  assert.equal(at(v), "H");
  keys(v, "G0");
  assert.equal(at(v), "i");
  keys(v, "ggfa");
  assert.equal(at(v), "a");
});

test("typing in place keeps markup", () => {
  const v = new Vim("One **two** three\n");
  keys(v, "wwi");
  assert.equal(v.mode, "insert");
  keys(v, "X<esc>");
  assert.equal(v.text, "One **two** Xthree\n");
  keys(v, "0wa!<esc>");
  assert.equal(v.text, "One **t!wo** Xthree\n");
  keys(v, "u");
  assert.equal(v.text, "One **two** Xthree\n");
  keys(v, "<c-r>");
  assert.equal(v.text, "One **t!wo** Xthree\n");
});

test("dw diw and x leave emphasis balanced", () => {
  const v = new Vim("a **bold** c\n");
  keys(v, "wdiw");
  assert.equal(v.text, "a  c\n");
  const w = new Vim("a *b* c\n");
  keys(w, "wx");
  assert.equal(w.text, "a  c\n");
  const y = new Vim("one two three\n");
  keys(y, "dw");
  assert.equal(y.text, "two three\n");
  keys(y, "wD");
  assert.equal(y.text, "two \n");
});

test("enter in paragraphs, lists and quotes", () => {
  const v = new Vim("Hello world\n");
  keys(v, "wi<cr>");
  assert.equal(v.text, "Hello\n\nworld\n");
  keys(v, "<esc>");
  const l = new Vim("- one\n- [ ] two\n");
  keys(l, "jA<cr>three");
  assert.equal(l.text, "- one\n- [ ] two\n- [ ] three\n");
  keys(l, "<cr><cr>after");
  assert.equal(l.text, "- one\n- [ ] two\n- [ ] three\n\nafter\n");
  const n = new Vim("1. a\n");
  keys(n, "A<cr>b<esc>");
  assert.equal(n.text, "1. a\n2. b\n");
  const q = new Vim("> a\n");
  keys(q, "A<cr>b<esc>");
  assert.equal(q.text, "> a\n> b\n");
});

test("o and O open blocks of the same kind", () => {
  const v = new Vim("# T\nnext\n");
  keys(v, "ox<esc>");
  assert.equal(v.text, "# T\n\nx\n\nnext\n");
  const l = new Vim("- a\n");
  keys(l, "ob<esc>Oc<esc>");
  assert.equal(l.text, "- a\n- c\n- b\n");
});

test("backspace at the start of a block", () => {
  const h = new Vim("## Title\n");
  keys(h, "i<bs><esc>");
  assert.equal(h.text, "Title\n");
  const l = new Vim("- a\n- b\n");
  keys(l, "ji<bs><esc>");
  assert.equal(l.text, "- a\nb\n");
  const p = new Vim("one\n\ntwo\n");
  keys(p, "ji<bs><esc>");
  assert.equal(p.text, "onetwo\n");
});

test("tables: typing, tab, enter, dd, o and alignment", () => {
  const t = "| a | b |\n|---|---|\n| 1 | 2 |\n";
  const v = new Vim(t);
  keys(v, "jA|x<esc>");
  assert.equal(v.text, "| a    | b   |\n| ---- | --- |\n| 1\\|x | 2   |\n");
  const w = new Vim(t);
  keys(w, "jA<tab><tab>z<esc>");
  assert.ok(w.text.includes("| z "), w.text);
  assert.equal(w.text.split("\n").filter(Boolean).length, 4);
  const d = new Vim(t);
  keys(d, "jdd");
  assert.equal(d.text, "| a | b |\n|---|---|\n");
  keys(d, "dd");
  assert.equal(d.text, "");
  const o = new Vim(t);
  keys(o, "oq<esc>");
  assert.equal(o.text.split("\n")[2].trim().startsWith("| q"), true, o.text);
});

test("visual deletes across table cells keep the pipes", () => {
  const v = new Vim("| ab | cd |\n|---|---|\n");
  keys(v, "lvld");
  assert.equal(v.text.split("\n")[0].replace(/ +/g, " "), "| a | d |");
});

test("visual line and put", () => {
  const v = new Vim("one\n\ntwo\n\nthree\n");
  keys(v, "Vd");
  assert.equal(v.text, "two\n\nthree\n");
  keys(v, "jp");
  assert.equal(v.text, "two\n\nthree\n\none\n");
});

test("format table keeps the cursor in its cell", () => {
  const m = parse("|a|bb|\n|-|-|\n|ccc|d|\n");
  const cur = m.text.indexOf("d");
  const f = formatTable(m, 0, cur);
  assert.equal(f.text, "| a   | bb  |\n| --- | --- |\n| ccc | d   |\n");
  assert.equal(f.text[f.cur], "d");
});

test("diff, remap and merge", () => {
  const before = "a\nb\nc\nd\n", after = "new\na\nb\nc\nd\n";
  assert.deepEqual(diffLines(before.split("\n"), after.split("\n")), [{ a0: 0, a1: 0, b0: 0, b1: 1 }]);
  assert.equal(after[remapOffset(before, after, before.indexOf("c"))], "c");
  assert.equal(merge3("a\nb\nc\n", "a\nB\nc\n", "a\nb\nc\nd\n"), "a\nB\nc\nd\n");
  assert.equal(merge3("a\nb\nc\n", "a\nX\nc\n", "a\nY\nc\n"), null);
  assert.equal(merge3("a\nb\n", "a\nb\n", "a\nb\n"), "a\nb\n");
});

test("search over visible text", () => {
  const v = new Vim("one **two** two\n");
  v.setSearch("two");
  assert.equal(v.matches().length, 2);
  v.nextMatch(1);
  assert.equal(v.text.slice(v.cur, v.cur + 3), "two");
  v.nextMatch(1);
  assert.equal(v.cur, v.text.lastIndexOf("two"));
});

test("table columns fill the width and fit their longest words", () => {
  const m = parse("| When | What |\n|---|---|\n| W27 | " + "a long sentence that wraps ".repeat(8) + "|\n| W28 | `consent-change-on-published-study` x |\n");
  const opts = { charW: 8, pad: 10 };
  const cols = tableColumns(m, 0, 800, opts);
  assert.equal(Math.round(cols.reduce((a, b) => a + b, 0)), 800);
  assert.ok(cols[0] >= 4 * 8 + 20, "When fits");
  assert.ok(cols[1] > cols[0]);
  const short = tableColumns(parse("| a | b |\n|---|---|\n| x | y |\n"), 0, 400, opts);
  assert.equal(Math.round(short[0] + short[1]), 400);
  assert.ok(rowHeight(m, 2, cols, { ...opts, line: 26, padY: 8 }) > rowHeight(m, 3, cols, { ...opts, line: 26, padY: 8 }));
});

test("a cell renders alone: trimmed, inline, with the caret", () => {
  const m = parse("| a | - b **c** |\n|---|---|\n");
  const c = m.info[0].cells[1];
  const r = renderCell(m, c.a, c.b);
  assert.ok(r.text.startsWith(FILL + "- b"), "kept from becoming a list");
  assert.equal(r.text.slice(r.toRender(c.a + 3), r.toRender(c.a + 4)), "b");
  assert.equal(r.toSource(r.toRender(c.a + 3)), c.a + 3);
  const at = m.text.indexOf("b ");
  const i = renderCell(m, c.a, c.b, { at, glyph: CARET, empty: false, raw: true });
  assert.equal(i.text.slice(i.caret[0], i.caret[1]), CARET);
  assert.equal(i.text.slice(i.toRender(at), i.toRender(at) + 1), "b");
});

test("empty document", () => {
  const v = new Vim("");
  keys(v, "ihello<esc>");
  assert.equal(v.text, "hello");
  keys(v, "ddu");
  assert.equal(v.text, "hello");
});
