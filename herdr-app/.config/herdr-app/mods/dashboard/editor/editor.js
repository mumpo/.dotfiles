// A markdown document rendered as it reads and edited in place with vim's
// modes: the cursor walks the rendered text (markup is skipped), and typing
// in a table cell, a list item or a heading keeps it one. Typed markup and
// the "/" menu turn a line into another block, as Notion does (format.js).
//
// Each top-level block is its own TextView, drawn with the Scroller so only
// the blocks on screen are built; the cursor, a Visual selection and search
// matches are painted with `highlight_range` (Insert's cursor too, over the
// character after the caret); where there's no character to paint (an empty
// cell, past a line's end) a blank is put into the block's text (blocks.js). A table is
// the exception: each row is its own item and each cell its own TextView, in columns
// laid out here, so every row is measured and the cursor's row is found exactly. The vim state
// machine is vim.js; edits that keep the structure are edit.js.
//
// Not a View: the host owns the focus handle and the keys, calls `key(e, cx)`
// and draws `view(t)` (and `keysView(t)` where it wants the key list). What
// the text is for (a file, a task's notes) stays with the host, through the
// callbacks.
//
// The canonical copy is mods/markdown/editor/; mods/dashboard/editor/ is a
// copy made by mods/markdown/sync-editor.sh (mods can't import each other).

import { div } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, TextView } from "gpui-base";
import { settings } from "herdr";
import { Scroller } from "./scroller.js";
import { FILL, charLen, lineOf, renderBlock, renderCell, rowHeight, tableColumns } from "./blocks.js";
import { cellAt, lastNav, locate, positions } from "./stops.js";
import { Vim } from "./vim.js";
import { DeadKeys } from "./dead.js";
import { diffLines, mapLine, remapOffset } from "./remap.js";

const GAP = 12;
const LINE = 26;
// A table cell's padding, and about how wide a character of body text is (for column widths and row heights).
const CELL = { pad: 10, padY: 8, charW: 8, line: LINE };
const RAW = new Set(["code", "front", "html", "ref"]);
// The cursor drawn where there's no character to sit on (an empty line, past a
// line's end): the braille blank, which draws empty but isn't whitespace, so
// the renderer doesn't trim it off a line's end as it does a space.
const SPOT = "⠀";
// A heading with no text ("#", "## ", "### ##"): its level.
const EMPTY_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+#*)?[ \t]*$/;
// TextView's heading sizes, h1 to h6.
const HEADING_SIZE = [29.25, 21.9, 18.25, 16.4, 14.6, 12.8];
const MENU_W = 280;
const MENU_ROW = 34;
const MENU_MAX = 11;
// The "/" menu's glyph per block.
const GLYPH = { text: "T", h1: "H1", h2: "H2", h3: "H3", bullet: "•", number: "1.", todo: "☐", quote: "❝", code: "</>", divider: "—", table: "▦" };
// What `?` lists.
export const KEYS = [
  ["h j k l", "Move (j / k keep the column, a table's cell)"],
  ["w b e  W B E", "Word motions"],
  ["0 ^ $  gg G  { }", "Line, document and block motions"],
  ["f t F T  ; ,", "Find a character on the line"],
  ["ctrl-d  ctrl-u  zz", "Half a page down / up, centre"],
  ["i a I A o O", "Insert (o / O: a new row, item or paragraph)"],
  ["x X s S r  J", "Delete / change characters, join lines"],
  ["d c y + motion", "dd cc yy, diw ci\" ya( …, D C Y"],
  ["p P  u  ctrl-r", "Put, undo, redo"],
  ["v V", "Visual: d c y > < J p"],
  [">> <<", "Indent a list item"],
  ["/  n N", "Search the text"],
  ["gx", "Open the link under the cursor"],
  ["Insert: ↵ ⇧↵ ⇥ ⇧⇥", "New paragraph / item / row, line break, next cell"],
  ["Insert: # - 1. [] > ``` --- ␣", "Start a heading, list, to-do, quote, code or divider"],
  ["Insert: /", "Turn the line into another block"],
];

const zoom = () => settings().zoom ?? 1;
const stop = (_e, cx) => cx.stop_propagation();

// The character a key types (null for chords like ctrl-d).
export function typed(e) {
  const c = e.key_char;
  return c && [...c].length === 1 && !/[\x00-\x1f\x7f]/.test(c) && !/^(ctrl|cmd)-/.test(e.keystroke) ? c : null;
}

export class MarkdownEditor {
  // opts: id (element ids), handle (the host's focus handle), column, pad, top
  // (the text column's width, its side padding, the space above it), keys
  // (more rows for the key list), clickInsert (a click types there), and the
  // callbacks onChange(cx), onFlush(cx) (leaving Insert), onSave(cx),
  // onLink(url, cx), onEscape(cx) (Esc in Normal with nothing pending),
  // onActivate(cx) (a click in the text).
  constructor(opts) {
    this.opts = { id: "md", column: 820, pad: 40, top: 16, keys: [], ...opts };
    this.id = this.opts.id;
    this.handle = this.opts.handle;
    this.vim = new Vim("");
    this.dead = new DeadKeys();
    this.scroll = new Scroller(`${this.id}-scroll`);
    this.heights = new Map();
    this.cols = new Map();
    this.items = [];
    this.colWidth = this.opts.column;
    this.active = true;
    this.keysOpen = false;
    this.searching = false;
    this.anchor = null;
    this.findField = InputState.new({ placeholder: "Search the text" });
    this.findField.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.findField.on("change", (_e, cx) => {
      // The `/` that opened the field can land in it.
      if (this.opening && Date.now() - this.opening < 80 && this.findField.value() === "/") this.findField.set_value("");
      this.vim.setSearch(this.findField.value());
      cx.notify();
    });
    this.findField.on("submit", (_e, cx) => this.closeSearch(false, cx));
  }

  get text() {
    return this.vim.text;
  }

  get mode() {
    return this.vim.mode;
  }

  modeText() {
    return { normal: "NORMAL", insert: "INSERT", visual: "VISUAL", vline: "V-LINE" }[this.vim.mode];
  }

  // A new text: the cursor at its start (or on 1-based `line`), in Normal.
  load(text, line = null) {
    this.vim = new Vim(text);
    if (line) this.vim.cur = this.vim.snap(this.vim.m.starts[this.vim.lineNumber(line)] ?? 0);
    this.heights.clear();
    this.cols.clear();
    this.scroll.top = 0;
    if (line) this.reveal(true);
  }

  // Shows `text` in place of the buffer, carrying the cursor and the top of the view.
  take(text, cx) {
    const before = this.vim.text;
    const hunks = diffLines(before.split("\n"), text.split("\n"));
    const anchor = this.anchorNow();
    const cur = remapOffset(before, text, this.vim.cur, hunks);
    this.vim.replace(text, cur);
    if (anchor) this.anchor = { line: mapLine(hunks, anchor.line).line, px: anchor.px };
    cx.notify();
  }

  // Back to Normal on 1-based `line`, shown in the middle.
  goto(line) {
    const v = this.vim;
    if (v.mode === "insert") v.leaveInsert();
    v.mode = "normal";
    v.cur = v.snap(v.m.starts[v.lineNumber(line)] ?? 0);
    this.reveal(true);
  }

  // Typing at the end of the text (or where the cursor is, with `here`).
  insert(here = false) {
    const v = this.vim;
    if (v.mode === "insert") return;
    if (v.mode !== "normal") { v.mode = "normal"; v.anchor = null; }
    if (here) { v.enterInsert(v.caretFor("i")); return; }
    // The last line with text (not the empty line a trailing newline makes).
    const last = Math.max(0, lastNav(v.m));
    v.cur = v.snap(v.m.starts[last]);
    v.enterInsert(v.caretFor("A"));
    this.reveal(false);
  }

  // Leaves Insert and Visual: the text stops taking keys.
  rest() {
    const v = this.vim;
    v.menu = null;
    if (v.mode === "insert") v.leaveInsert();
    if (v.mode !== "normal") { v.mode = "normal"; v.anchor = null; }
  }

  // The search field has the keyboard when it's open; true when it took it.
  takeKeys() {
    if (!this.searching) return false;
    this.findField.focus();
    return true;
  }

  // ---- keys -------------------------------------------------------------------------

  // The host's key-ups: a dead key sends nothing else.
  keyUp(e) {
    if (this.vim.mode === "insert" && !this.searching && !this.vim.menu) this.dead.up(e);
  }

  // A key for the text; true when it was taken.
  key(e, cx) {
    const k = e.keystroke, v = this.vim;
    if (this.searching) {
      if (k === "escape") { this.closeSearch(true, cx); return true; }
      return false;
    }
    if (this.keysOpen && k === "escape") { this.keysOpen = false; cx.notify(); return true; }
    if (k === "cmd-v") { this.after(v.paste(cx.read_from_clipboard() ?? ""), cx); return true; }
    if (k === "cmd-c" && (v.mode === "visual" || v.mode === "vline")) { this.after(v.key("y", "y"), cx); return true; }
    if (k === "cmd-s") { this.opts.onSave?.(cx); return true; }
    if (k.startsWith("cmd-") && !(v.mode === "insert" && ["cmd-left", "cmd-right", "cmd-backspace"].includes(k))) return false;
    if (k === "escape" && v.mode === "normal" && !v.pending && !v.count && this.opts.onEscape) { this.opts.onEscape(cx); return true; }
    if (v.mode !== "insert" || v.menu) {
      this.dead.pending = null;
      this.after(v.key(k, typed(e)), cx);
      return true;
    }
    const ch = this.dead.feed(e, typed(e));
    if (ch === false) return true;
    // A composed character goes in as typed text, not as the key that finished it (a space).
    this.after(ch != null && ch !== typed(e) ? v.key(ch, ch) : v.key(k, ch), cx);
    return true;
  }

  // What a key did, for the view: saving, the clipboard, scrolling.
  after(fx, cx) {
    if (fx.yank != null && fx.yank !== "") cx.write_to_clipboard(fx.yank);
    if (fx.changed) this.opts.onChange?.(cx);
    if (fx.flush) this.opts.onFlush?.(cx);
    if (fx.search) this.openSearch(cx);
    if (fx.help) this.keysOpen = !this.keysOpen;
    if (fx.link != null) this.linkAt(fx.link, cx);
    if (fx.half) {
      // The cursor moves as far down the page as the view does (a table row is many lines' height).
      const half = fx.half * (this.scroll.height || 600) / 2;
      const m = this.vim.m, line = this.vim.line();
      let to = this.lineAt(this.lineY(line) + half);
      // Not on a row that starts above where the view lands.
      const top = Math.max(0, Math.min(this.scroll.top + half, this.scroll.total() - (this.scroll.height || 600)));
      for (let i = to + 1; this.lineY(to) < top && i < m.info.length; i++) if (m.info[i].nav) to = i;
      let n = 0;
      for (let i = Math.min(line, to); i <= Math.max(line, to); i++) if (i !== line && m.info[i]?.nav) n++;
      if (n) {
        this.vim.count = String(n);
        this.vim.key(fx.half > 0 ? "j" : "k", fx.half > 0 ? "j" : "k");
      }
      this.scroll.glide(this.scroll.top + half, cx);
    }
    this.reveal(Boolean(fx.center));
    cx.notify();
  }

  openSearch(cx) {
    this.opening = Date.now();
    this.findField.set_value(this.vim.pattern ?? "");
    this.searchFrom = this.vim.cur;
    this.findField.focus();
    cx.notify();
  }

  // Enter: to the first match after where the search began; Esc: the highlight goes too.
  closeSearch(clear, cx) {
    this.searching = false;
    if (clear) this.vim.setSearch(null);
    else {
      this.vim.setSearch(this.findField.value());
      this.vim.cur = this.searchFrom ?? this.vim.cur;
      this.vim.nextMatch(1);
      this.reveal(false);
    }
    this.findField.blur();
    this.handle.focus();
    cx.notify();
  }

  // gx: the link at `off` (a markdown link, an autolink or a bare URL), for the host to follow.
  linkAt(off, cx) {
    const m = this.vim.m, line = lineOf(m, off), text = m.lines[line], col = off - m.starts[line];
    const pats = [/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, /<((?:https?|mailto):[^>\s]+)>/g, /\b(https?:\/\/[^\s)>\]]+)/g];
    for (const re of pats) {
      for (const hit of text.matchAll(re)) {
        if (col >= hit.index && col < hit.index + hit[0].length) { this.opts.onLink?.(hit[1], cx); return; }
      }
    }
  }

  // ---- mouse ------------------------------------------------------------------------

  // A press on a block: the cursor to about where it landed (TextView doesn't
  // say which character), refined by a selection if one follows.
  pressed(it, e, cx) {
    this.handle.focus();
    this.opts.onActivate?.(cx);
    const v = this.vim, m = v.m;
    v.menu = null;
    const done = (off) => {
      v.click(off);
      if (this.opts.clickInsert && v.mode === "normal") v.enterInsert(off);
      cx.notify();
    };
    if (it.blank != null) { done(m.info[it.blank].ins); return; }
    const b = m.blocks[it.bi];
    const h = Math.max(1, this.height(it) - this.gap(it));
    const y = (e.local_position?.y ?? 0) / zoom(), x = (e.local_position?.x ?? 0) / zoom();
    const w = Math.max(1, this.colWidth);
    if (it.row != null) {
      // The cell under the press, by the table's columns.
      let k = 0;
      for (let acc = it.cols[0]; k < it.cols.length - 1 && x >= acc; acc += it.cols[++k]);
      const p = positions(m, it.row);
      const q = p.find((q) => q.cell === k) ?? p[0];
      done(q ? q.off : m.info[it.row].ins);
      return;
    }
    const lines = [];
    for (let i = b.from; i < b.to; i++) if (m.info[i].nav && positions(m, i).length) lines.push(i);
    if (!lines.length) { done(m.starts[b.from]); return; }
    const fx = Math.max(0, Math.min(0.999, x / w)), fy = Math.max(0, Math.min(0.999, y / h));
    let off;
    if (b.kind === "para" || b.kind === "heading") {
      const flat = lines.flatMap((i) => positions(m, i));
      const rows = Math.max(1, Math.round(h / (b.kind === "heading" ? 40 : LINE)));
      const frac = (Math.floor(fy * rows) + fx) / rows;
      off = flat[Math.min(flat.length - 1, Math.floor(frac * flat.length))].off;
    } else {
      const line = lines[Math.min(lines.length - 1, Math.floor(fy * lines.length))];
      const p = positions(m, line);
      off = p[Math.min(p.length - 1, Math.floor(fx * p.length * 1.6))].off;
    }
    done(off);
  }

  // A drag or a double-click in a block: a Visual selection over it.
  selected(r, sel, cx) {
    if (!sel?.range) return;
    const a = r.toSource(sel.range.start), b = r.toSource(sel.range.end);
    this.vim.click(a, b > a ? b : null);
    this.handle.focus();
    this.opts.onActivate?.(cx);
    cx.notify();
  }

  // ---- what's drawn ------------------------------------------------------------------

  // The blocks, and a stand-in for the empty line the cursor is on outside them.
  // A table is a row per item (its header with the delimiter row), so each is measured.
  buildItems() {
    const m = this.vim.m;
    const { column, pad } = this.opts;
    this.colWidth = Math.max(200, Math.min(column, (this.scroll.width || column + 2 * pad) - 2 * pad));
    const out = [];
    m.blocks.forEach((b, bi) => {
      if (b.kind !== "table") { out.push({ bi, from: b.from, to: b.to, key: b.kind + ":" + m.text.slice(b.start, b.end) }); return; }
      const cols = this.columns(bi);
      const sig = "tr:" + cols.map(Math.round).join(",") + ":";
      for (let i = b.from; i < b.to; i++) {
        if (i === b.from + 1) continue;
        const head = i === b.from, to = head ? i + 2 : i + 1;
        out.push({ bi, from: i, to, row: i, head, last: to >= b.to, cols, key: sig + (head ? "h:" : "") + m.lines[i] });
      }
    });
    const line = this.vim.line();
    if (m.info[line] && m.info[line].block < 0) {
      const at = out.findIndex((it) => it.from > line);
      out.splice(at < 0 ? out.length : at, 0, { blank: line, from: line, to: line + 1, key: "blank" });
    }
    if (!out.length) out.push({ blank: 0, from: 0, to: 1, key: "blank" });
    this.items = out;
    return out;
  }

  // A block's height: measured for its text, else as its place last measured (a block
  // being typed in changes text every key), else estimated.
  height(it) {
    return this.heights.get(it.key) ?? this.heights.get(this.place(it)) ?? this.estimate(it);
  }

  // An item's place, for its last measured height while its text changes.
  place(it) {
    return "@" + (it.bi ?? "blank") + (it.row != null ? ":" + it.row : "");
  }

  // The space under an item: a table's rows sit flush.
  gap(it) {
    return it.row != null && !it.last ? 0 : GAP;
  }

  // The lines an item draws, for a line's share of it (a table row: one).
  span(it) {
    return it.row != null ? 1 : Math.max(1, it.to - it.from);
  }

  // A table's column widths for the current column, kept while its text and the width are the same.
  columns(bi) {
    const m = this.vim.m, b = m.blocks[bi];
    const key = this.colWidth + ":" + m.text.slice(b.start, b.end);
    let cols = this.cols.get(key);
    if (!cols) {
      if (this.cols.size > 200) this.cols.clear();
      cols = tableColumns(m, bi, this.colWidth, CELL);
      this.cols.set(key, cols);
    }
    return cols;
  }

  estimate(it) {
    if (it.blank != null) return LINE + GAP;
    if (it.row != null) return rowHeight(this.vim.m, it.row, it.cols, CELL) + (it.head ? 1 : 0) + this.gap(it);
    const b = this.vim.m.blocks[it.bi];
    const n = it.to - it.from;
    if (b.kind === "heading") return 44 + GAP;
    if (b.kind === "code" || b.kind === "front") return n * 20 + 40 + GAP;
    if (b.kind === "hr") return 12 + GAP;
    return n * LINE + GAP;
  }

  // Where `line` is down the document (within its block, by the line's share of it).
  lineY(line) {
    const items = this.buildItems();
    this.scroll.measure(items.map((it) => this.height(it)));
    let i = items.findIndex((it) => it.to > line);
    if (i < 0) return this.scroll.total();
    const it = items[i];
    if (line < it.from) return this.scroll.offsets[i];
    return this.scroll.offsets[i] + ((line - it.from) / this.span(it)) * (this.height(it) - this.gap(it));
  }

  // The line drawn at `y` down the document.
  lineAt(y) {
    const items = this.items, off = this.scroll.offsets;
    if (!items?.length) return 0;
    let i = 0;
    while (i + 1 < items.length && off[i + 1] <= y) i++;
    const it = items[i];
    const f = Math.max(0, Math.min(0.999, (y - off[i]) / Math.max(1, this.height(it) - this.gap(it))));
    return Math.min(it.to - 1, it.from + Math.floor(f * this.span(it)));
  }

  // The first block on screen: its first line and how far it's scrolled past.
  anchorNow() {
    const items = this.items ?? [];
    const i = this.scroll.indexAt(0);
    if (i < 0 || !items[i]) return null;
    return { line: items[i].from, px: this.scroll.top - this.scroll.offsets[i] };
  }

  // Keeps the cursor's line on screen (within its block, by the line's share of it).
  reveal(center) {
    const items = this.buildItems();
    const v = this.vim, line = v.line();
    const i = items.findIndex((it) => line >= it.from && line < it.to);
    if (i < 0) return;
    const it = items[i];
    const h = this.height(it) - this.gap(it);
    const n = this.span(it);
    const y0 = ((line - it.from) / n) * h;
    this.scroll.reveal(i, { center, margin: 40, sub: [Math.max(0, y0 - 4), Math.min(h + GAP, y0 + h / n + 8)] });
  }

  // TextView paints behind text but can't recolor it, so on a light theme the
  // cursor stays light enough for the dark text on it to read.
  colors(t) {
    if (!settings().dark) return { cursor: t.accent + "38", insert: t.accent + "5c", sel: t.accent + "24", match: t.ansi3 + "45" };
    return { cursor: t.accent + "66", insert: t.accent + "aa", sel: t.accent + "33", match: t.ansi3 + "55" };
  }

  blockItem(it, i, t, c) {
    const v = this.vim, m = v.m;
    const line = v.line(), li = m.info[line];
    let content;
    let here = false;
    if (it.blank != null) {
      here = this.active;
      const text = FILL + SPOT;
      content = TextView.markdown(`${this.id}-blank`, text);
      if (here) content = content.highlight_range(FILL.length, text.length, v.mode === "insert" ? c.insert : c.cursor);
    } else if (it.row != null) {
      here = this.active && li.block === it.bi && line >= it.from && line < it.to;
      content = this.rowView(it, i, here, t, c);
    } else {
      const b = m.blocks[it.bi];
      here = this.active && li.block === it.bi;
      const { inject, cursor } = here ? this.marks(b) : {};
      const r = renderBlock(m, it.bi, inject);
      content = this.textView(`${this.id}-tv-${i}`, r, b.start, b.end, cursor, c);
      const level = b.kind === "heading" && !b.setext ? EMPTY_HEADING.exec(m.lines[b.from])?.[1].length : 0;
      if (level) content = this.placeholder(content, level, t);
    }
    const h = this.height(it) - this.gap(it);
    const n = this.span(it);
    const gutter = here && v.mode !== "insert";
    const sel = v.selectedLines();
    const inSel = sel && it.from <= sel[1] && it.to - 1 >= sel[0];
    return h_flex().id(`${this.id}-item-${i}`).w_full().justify_center()
      .on_size_change((size, cx) => {
        const hh = size.height / zoom();
        this.heights.set(this.place(it), hh);
        if (Math.abs((this.heights.get(it.key) ?? -1) - hh) > 0.5) { this.heights.set(it.key, hh); cx.notify(); }
      })
      .child(div().relative().w(this.colWidth).pb(this.gap(it))
        .on_mouse_down("left", (e, cx) => this.pressed(it, e, cx))
        .child(content)
        .when(gutter || inSel, (el) => el.child(div().absolute().left(-14).w(3).rounded(2).bg(inSel ? c.sel : t.accent)
          .top(inSel ? 0 : Math.max(0, ((line - it.from) / n) * h)).h(inSel ? h : Math.max(14, h / n)))));
  }

  // Where the cursor draws in block `b`: a character to paint, or a blank put into the text.
  marks(b) {
    const v = this.vim, m = v.m, line = v.line(), li = m.info[line];
    let inject = null, cursor = null;
    const ci = cellAt(m, line, v.cur);
    const cell = ci >= 0 ? li.cells[ci] : null;
    if (v.mode === "insert") {
      // On the character after the caret, as vim draws it; past a cell's last
      // character there is none, so a blank one is drawn there.
      if (cell && cell.stops.includes(v.cur)) cursor = [v.cur, v.cur + charLen(m.text, v.cur)];
      else inject = { at: v.cur, glyph: SPOT, empty: !cell || !cell.stops.length, raw: RAW.has(b.kind) };
    } else {
      const pos = locate(m, v.cur).pos;
      if (pos && !pos.empty) cursor = [pos.off, pos.off + charLen(m.text, pos.off)];
      else if (pos && b.kind !== "hr") inject = { at: pos.off, glyph: SPOT, empty: true, raw: true };
    }
    return { inject, cursor };
  }

  // An empty heading's name drawn faded in its place, as Notion does ("Heading 1"),
  // with the block over it for the cursor's blank (TextView can't recolor text,
  // and an empty heading draws no height of its own).
  placeholder(content, level, t) {
    return div().relative()
      .child(div().text_size(HEADING_SIZE[level - 1]).font_semibold().text_color(t.dim).child(`Heading ${level}`))
      .child(div().absolute().top(0).left(0).w_full().child(content));
  }

  // The TextView for source [start, end) rendered as `r`, with the selection, matches and cursor painted.
  textView(id, r, start, end, cursor, c) {
    const v = this.vim;
    let tv = TextView.markdown(id, r.text).raw_html(false).selectable(true);
    const paint = (a, z, color) => {
      if (z <= start - 1 || a > end) return;
      const x = r.toRender(Math.max(a, start)), y = r.toRender(Math.min(z, end));
      if (y > x) tv = tv.highlight_range(x, y, color);
    };
    for (const [a, z] of this.selection) paint(a, z, c.sel);
    for (const hit of this.matches) paint(hit.a, hit.b, c.match);
    const mark = v.mode === "insert" ? c.insert : c.cursor;
    if (cursor) paint(cursor[0], cursor[1], mark);
    if (r.caret) tv = tv.highlight_range(r.caret[0], r.caret[1], mark);
    return tv.on_selection_change((sel, cx) => this.selected(r, sel, cx))
      .on_link_click((url, cx) => this.opts.onLink?.(url, cx));
  }

  // A table row: its cells side by side in the table's columns, each its own TextView.
  rowView(it, i, here, t, c) {
    const m = this.vim.m, cells = m.info[it.row].cells;
    const { inject, cursor } = here ? this.marks(m.blocks[it.bi]) : {};
    const at = here ? cellAt(m, it.row, this.vim.cur) : -1;
    return h_flex().w_full().items_stretch().border_b(1).border_color(t.border)
      .when(it.head, (el) => el.border_t(1).bg(t.hover))
      .children(it.cols.map((w, k) => {
        const cell = cells[k];
        const box = div().w(w).flex_none().min_w(0).px(CELL.pad).py(CELL.padY).border_r(1).border_color(t.border)
          .when(k === 0, (el) => el.border_l(1));
        if (!cell) return box;
        const r = renderCell(m, cell.a, cell.b, k === at ? inject : null);
        return box.child(this.textView(`${this.id}-tv-${i}-${k}`, r, cell.a, cell.b, cursor, c));
      }));
  }

  // The "/" menu, under the cursor's line (over it near the bottom).
  menuView(t) {
    const v = this.vim;
    if (!v.menu || !this.active) return null;
    const items = v.menuItems();
    const rows = Math.min(MENU_MAX, Math.max(1, items.length));
    const h = rows * MENU_ROW + 34;
    const y = this.opts.top + this.lineY(v.line()) - this.scroll.top;
    const below = y + LINE + 6;
    const top = below + h > (this.scroll.viewportHeight || 600) + this.opts.top ? Math.max(0, y - h - 6) : below;
    const left = Math.max(8, ((this.scroll.width || this.colWidth) - this.colWidth) / 2);
    const row = (b, i) => h_flex().id(`${this.id}-menu-${b.kind}`).h(MENU_ROW).flex_none().px(6).gap(10).items_center().rounded(6)
      .cursor_pointer().when(i === v.menu.sel, (el) => el.bg(t.hover)).hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.after(v.clickMenu(i), cx); })
      .child(div().size(24).flex_none().flex().items_center().justify_center().rounded(5).border(1).border_color(t.border).bg(t.background)
        .text_size(11).font_semibold().text_color(t.muted).child(GLYPH[b.kind] ?? ""))
      .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(b.label))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(b.hint));
    return v_flex().id(`${this.id}-menu`).absolute().top(top).left(left).w(MENU_W).max_h(h).p(4).gap(0)
      .rounded(8).border(1).border_color(t.border).bg(t.popover).shadow_lg()
      .on_mouse_down("left", stop)
      .child(div().h(24).px(6).flex().items_center().text_size(11.5).text_color(t.dim)
        .child(items.length ? (v.menuQuery() ? `Blocks matching “${v.menuQuery()}”` : "Turn into") : "No block matches"))
      .child(v_flex().id(`${this.id}-menu-list`).overflow_y_scroll().children(items.map(row)));
  }

  searchBar(t) {
    return h_flex().absolute().bottom(12).right(16).w(340).h(34).px(10).gap(8).items_center().rounded(8).border_1().border_color(t.accent).bg(t.popover).shadow_lg()
      .child(div().text_size(13).text_color(t.dim).child("/"))
      .child(Input.new(this.findField).flex_1().min_w(0).text_size(13))
      .child(div().text_size(11.5).text_color(t.dim).child(this.vim.pattern ? String(this.vim.matches().length) : ""));
  }

  // The key list (`?`), for the host to place.
  keysView(t) {
    if (!this.keysOpen) return null;
    return v_flex().w(480).p(8).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .on_mouse_down("left", stop)
      .child(div().px(6).pb(4).text_size(11.5).font_semibold().text_color(t.dim).child("Keys"))
      .children([...KEYS, ...this.opts.keys].map(([key, what]) => h_flex().h(24).px(6).gap(10).items_center()
        .child(div().w(170).flex_none().text_size(12).text_color(t.foreground).child(key))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(what))));
  }

  // The document: the blocks on screen, with the search bar and the "/" menu over them.
  view(t) {
    const v = this.vim, c = this.colors(t);
    this.selection = v.selection();
    this.matches = v.matches();
    const items = this.buildItems();
    this.scroll.measure(items.map((it) => this.height(it)));
    if (this.anchor) {
      const k = items.findIndex((it) => it.to > this.anchor.line);
      if (k >= 0) { this.scroll.top = this.scroll.offsets[k] + this.anchor.px; this.scroll.clamp(); }
      this.anchor = null;
    }
    const menu = this.menuView(t);
    return v_flex().id(`${this.id}-doc`).relative().flex_1().min_w(0).min_h(0).h_full().pt(this.opts.top)
      .child(this.scroll.view(t, (i) => this.blockItem(items[i], i, t, c)))
      .when(Boolean(menu), (el) => el.child(menu))
      .when(this.searching, (el) => el.child(this.searchBar(t)));
  }
}
