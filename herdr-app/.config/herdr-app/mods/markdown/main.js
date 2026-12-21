// A markdown file as a tab, rendered as it reads and edited in place with
// vim's modes: the cursor walks the rendered text (markup is skipped), and
// typing in a table cell, a list item or a heading keeps it one. Every
// change is saved a moment later (no :w), and a change on disk (an agent
// editing the file) is merged in, keeping the cursor and the view where
// they were.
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
// A navigator on the left (ctrl-b) lists the folder's markdown files; with
// no file open it's all there is. ctrl-h / ctrl-l move between it and the
// document (else to the pane there).
//
// Opened through `mod.open {name: "markdown"}` (an invisible overlay copy
// that opens a new tab on the focused place's folder), `md-open`, or a
// cmd-click on a .md path in a terminal (link.js).

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, TextView } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, layout, nextCommand, notify, panes, props, readTextFile, run, setShared, settings, shared, spaces, theme, watchFolder, writeTextFile } from "herdr";
import { Scroller } from "./scroller.js";
import { fileTree, treeRows } from "./tree.js";
import { FILL, charLen, lineOf, renderBlock, renderCell, rowHeight, tableColumns } from "./blocks.js";
import { cellAt, locate, positions } from "./stops.js";
import { Vim } from "./vim.js";
import { diffLines, mapLine, merge3, remapOffset } from "./remap.js";
import { basename, dirname, openTab, rootOf } from "./open.js";

const ICON = "mods/markdown";
const PAD = 40;
const COLUMN = 820;
const GAP = 12;
const LINE = 26;
// A table cell's padding, and about how wide a character of body text is (for column widths and row heights).
const CELL = { pad: 10, padY: 8, charW: 8, line: LINE };
const TREE = 260;
const TREE_ROW = 28;
const SAVE_DELAY = 300;
const LIST_MAX = 5000;
const RAW = new Set(["code", "front", "html", "ref"]);
// The cursor drawn where there's no character to sit on (an empty line, past a line's end): an en space.
const SPOT = " ";
const EXT = /\.(md|markdown|mdx)$/i;
// What `?` lists.
const KEYS = [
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
  ["ctrl-b  ctrl-h  ctrl-l", "Navigator: show, go to it, back"],
  ["?", "These keys"],
];

const message = (e) => String(e?.message ?? e);
const zoom = () => settings().zoom ?? 1;
const stop = (_e, cx) => cx.stop_propagation();

// Where the person is working: a chat, review or markdown pane's folder,
// else the focused terminal's folder or the space's.
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const modCwd = pane && !pane.terminal ? shared("chat.cwd")?.[pane.tab] ?? shared("review.root")?.[pane.tab] ?? shared("markdown.root")?.[pane.tab] : null;
  return { cwd: modCwd || pane?.cwd || f?.cwd || space?.folder || home(), on: space?.machine ?? null, space: space?.id ?? null };
}

// Whether the shown layout's pane header is github-pane, which draws this pane's bar in its row.
function hostedBar() {
  const frame = (node) => {
    if (!node || node.hidden) return null;
    if (node.content?.tab && node.content.pane) return node.content.pane;
    let children = node.children ?? [];
    if (node.type === "stack") {
      const visible = children.filter((c) => !c.hidden);
      children = [visible.find((c) => c.id === node.active) ?? visible[0]];
    }
    for (const c of children) {
      const found = frame(c);
      if (found) return found;
    }
    return null;
  };
  return frame(layout())?.header?.content?.mod === "github-pane";
}

// The character a key types (null for chords like ctrl-d).
function typed(e) {
  const c = e.key_char;
  return c && [...c].length === 1 && !/[\x00-\x1f\x7f]/.test(c) && !/^(ctrl|cmd)-/.test(e.keystroke) ? c : null;
}

// The files whose path has the query's characters in order (case-insensitive).
function fuzzy(files, q) {
  const needle = q.toLowerCase();
  const out = [];
  for (const f of files) {
    const hay = f.toLowerCase();
    let i = 0;
    for (let k = 0; k < hay.length && i < needle.length; k++) if (hay[k] === needle[i]) i++;
    if (i === needle.length) out.push({ path: f, score: (hay.includes(needle) ? 0 : 1000) + f.length });
  }
  return out.sort((a, b) => a.score - b.score).map((x) => x.path);
}

export default class Markdown extends View {
  init(_props, cx) {
    const p = props() || {};
    this.overlay = p.overlay ?? null;
    this.slot = p.slot ?? null;
    this.space = p.space ?? focused()?.space ?? null;
    this.cwd = p.cwd || location().cwd;
    this.root = p.root ?? null;
    this.file = p.file ?? null;
    this.wantLine = p.line ?? null;
    this.handle = cx.focus_handle();
    this.vim = new Vim("");
    this.raw = null; // the file as last read or written (null: not on disk)
    this.disk = null; // the same, with \n line ends
    this.eol = "\n";
    this.dirty = false;
    this.writing = false;
    this.tick = 0;
    this.status = this.file ? "loading" : "";
    this.error = null;
    this.gen = 0;
    this.scroll = new Scroller("md-scroll");
    this.treeScroll = new Scroller("md-tree");
    this.heights = new Map();
    this.width = 0;
    this.area = this.file ? "doc" : "tree";
    this.treeOpen = !this.file || (shared("markdown.tree") ?? false);
    this.files = null;
    this.treeFolded = new Set();
    this.treeSel = null;
    this.keysOpen = false;
    this.searching = false;
    this.filtering = false;
    this.started = Date.now();
    this.findField = InputState.new({ placeholder: "Search the text" });
    this.findField.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.findField.on("change", (_e, cx) => {
      // The `/` that opened the field can land in it.
      if (this.opening && Date.now() - this.opening < 80 && this.findField.value() === "/") this.findField.set_value("");
      this.vim.setSearch(this.findField.value());
      cx.notify();
    });
    this.findField.on("submit", (_e, cx) => this.closeSearch(false, cx));
    this.filterField = InputState.new({ placeholder: "Filter files" });
    this.filterField.on("focus", (_e, cx) => { this.filtering = true; cx.notify(); });
    this.filterField.on("change", (_e, cx) => {
      if (this.opening && Date.now() - this.opening < 80 && this.filterField.value() === "/") this.filterField.set_value("");
      this.treeSel = null;
      cx.notify();
    });
    this.filterField.on("submit", (_e, cx) => { const r = this.treeList()[this.treeIndex()]; if (r?.kind === "file") this.openFile(r.path, cx); this.closeFilter(cx); });
    if (checking()) return;
    if (this.overlay) {
      cx.spawn(async () => this.openFromOverlay());
      return;
    }
    cx.spawn(async (cx) => this.identify(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.takeKeys();
        else if (c === "toggle-tree") this.toggleTree(cx);
        else if (c === "left") this.sideKey(-1, cx);
        else if (c === "right") this.sideKey(1, cx);
        cx.notify();
      }
    });
    cx.spawn(async (cx) => this.start(cx));
    cx.timer.every(150, (cx) => this.tickle(cx));
  }

  async close() {
    this.closed = true;
    this.watch?.cancel();
    this.treeWatch?.cancel();
    if (this.dirty && this.file && !this.writing) {
      try { await writeTextFile(this.file, this.toDisk(this.vim.text), this.raw); } catch { /* the file changed: theirs stays */ }
    }
    if (!this.tab) return;
    for (const key of ["markdown.root", "markdown.file", "markdown.bar", "markdown.do", "markdown.goto"]) {
      const all = { ...(shared(key) ?? {}) };
      if (!(this.tab in all)) continue;
      delete all[this.tab];
      setShared(key, all);
    }
  }

  // ---- opening ----------------------------------------------------------------------

  // The overlay copy: a new Markdown tab on the focused place's folder.
  async openFromOverlay() {
    try {
      const { cwd, on, space } = location();
      if (on) notify({ title: "Markdown", body: "Markdown tabs edit files on this computer only.", level: "error" });
      else openTab({ cwd, space });
    } catch (e) {
      notify({ title: "Markdown", body: message(e), level: "error" });
    } finally {
      closeOverlay(this.overlay);
    }
  }

  // This tab's id, found by its launch name; then its title. A file already
  // open in another Markdown tab is shown there instead, and this tab goes.
  async identify(cx) {
    if (!this.slot) return;
    const marker = "Markdown " + this.slot;
    for (let attempt = 0; attempt < 40 && !this.tab; attempt++) {
      let list = spaces();
      if (attempt > 0) {
        try { list = JSON.parse((await exec("herdr-app", ["ls"])).stdout).spaces ?? list; } catch { /* keep spaces() */ }
      }
      const tabs = list.flatMap((s) => s.tabs ?? []);
      this.tab = tabs.find((t) => t.name === marker)?.id || tabs.find((t) => t.id === shared("markdown.tab." + this.slot))?.id;
      if (!this.tab) await cx.sleep(50);
    }
    if (!this.tab) return;
    setShared("markdown.tab." + this.slot, this.tab);
    const open = Object.entries(shared("markdown.file") ?? {}).find(([tab, f]) => tab !== this.tab && f === this.file);
    const live = open && spaces().some((s) => (s.tabs ?? []).some((t) => t.id === open[0]));
    if (this.file && live) {
      setShared("markdown.goto", { ...(shared("markdown.goto") ?? {}), [open[0]]: { line: this.wantLine, at: Date.now() } });
      run("tab.select", { id: open[0] });
      this.closed = true;
      run("tab.close", { id: this.tab, confirmed: true });
      return;
    }
    this.retitle();
    this.publish();
  }

  retitle() {
    if (!this.tab) return;
    const name = this.file ? basename(this.file) : "Markdown";
    if (name !== this.title) { this.title = name; run("tab.rename", { id: this.tab, name }); }
  }

  publish() {
    if (!this.tab) return;
    const put = (key, value) => {
      if (shared(key)?.[this.tab] === value) return;
      setShared(key, { ...(shared(key) ?? {}), [this.tab]: value });
    };
    put("markdown.root", this.root ?? this.cwd);
    put("markdown.file", this.file);
  }

  async start(cx) {
    if (!this.root) this.root = this.file ? await rootOf(dirname(this.file)) : this.cwd;
    this.publish();
    this.listFiles(cx);
    this.watchTree(cx);
    if (this.file) await this.load(this.file, this.wantLine, cx);
    else cx.notify();
  }

  // ---- the file --------------------------------------------------------------------

  toDisk(text) {
    return this.eol === "\n" ? text : text.replace(/\n/g, this.eol);
  }

  async load(file, line, cx) {
    const gen = ++this.gen;
    this.watch?.cancel();
    this.file = file;
    this.status = "loading";
    this.error = null;
    this.retitle();
    this.publish();
    cx.notify();
    let raw = null;
    try { raw = await readTextFile(file); } catch (e) { this.error = message(e); }
    if (gen !== this.gen) return;
    this.raw = raw;
    this.eol = raw?.includes("\r\n") ? "\r\n" : "\n";
    this.disk = raw == null ? null : raw.replace(/\r\n/g, "\n");
    const mode = this.vim.mode;
    this.vim = new Vim(this.disk ?? "");
    if (mode !== "normal") this.vim.mode = "normal";
    if (line) this.vim.cur = this.vim.snap(this.vim.m.starts[this.vim.lineNumber(line)] ?? 0);
    this.dirty = false;
    this.status = raw == null && !this.error ? "new" : "saved";
    this.heights.clear();
    this.cols?.clear();
    this.scroll.top = 0;
    if (line) this.reveal(true);
    this.area = "doc";
    this.takeKeys();
    cx.notify();
    this.watchFile(gen, cx);
  }

  // Another file in this tab: the current one saved first.
  openFile(path, cx, line = null) {
    const abs = path.startsWith("/") ? path : `${this.root}/${path}`;
    cx.spawn(async (cx) => {
      if (this.dirty) await this.write(cx);
      await this.load(abs, line, cx);
      this.treeSel = null;
    });
  }

  // The watch reports real paths (/tmp is /private/tmp on macOS), so the file is matched by both.
  watchFile(gen, cx) {
    const dir = dirname(this.file);
    cx.spawn(async (cx) => {
      let real = this.file;
      try {
        const r = await exec("realpath", [this.file]);
        if (r.code === 0 && r.stdout.trim()) real = r.stdout.trim();
      } catch { /* keep the path as given */ }
      const names = new Set([this.file, real]);
      const dirs = [dir, dirname(real)];
      const hit = (p) => {
        const q = p.replace(/\/$/, "");
        return names.has(q) || dirs.includes(q) || [...names].some((n) => n.startsWith(q + "/"));
      };
      for (;;) {
        if (gen !== this.gen || this.closed) return;
        const w = (this.watch = watchFolder(dir));
        let changed;
        try { changed = await w; } catch { await cx.sleep(2000); continue; }
        if (gen !== this.gen || this.closed) return;
        if (changed.some(hit)) await this.reread(gen, cx);
      }
    });
  }

  // The file changed on disk: taken in (merged with unsaved edits), the
  // cursor and the view kept on the same text.
  async reread(gen, cx) {
    let raw;
    try { raw = await readTextFile(this.file); } catch { return; }
    if (gen !== this.gen) return;
    if (raw === this.raw) return;
    if (raw == null) {
      this.raw = null;
      this.disk = null;
      this.status = "deleted";
      cx.notify();
      return;
    }
    const text = raw.replace(/\r\n/g, "\n");
    const base = this.disk;
    this.raw = raw;
    this.disk = text;
    if (text === this.vim.text) { this.dirty = false; this.status = "saved"; cx.notify(); return; }
    if (!this.dirty || base == null) {
      this.take(text, cx);
      this.status = "saved";
    } else {
      const merged = merge3(base, this.vim.text, text);
      if (merged == null) {
        this.take(text, cx);
        this.dirty = false;
        this.status = "saved";
        notify({ title: "Markdown", body: `${basename(this.file)} changed on disk where you were editing: the file's version is shown (u brings yours back).`, level: "warning" });
      } else {
        this.take(merged, cx);
        this.status = "merged";
        this.edited(cx);
      }
    }
    cx.notify();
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

  // The first block on screen: its first line and how far it's scrolled past.
  anchorNow() {
    const items = this.items ?? [];
    const i = this.scroll.indexAt(0);
    if (i < 0 || !items[i]) return null;
    return { line: items[i].from, px: this.scroll.top - this.scroll.offsets[i] };
  }

  // A change: written a moment after the last one.
  edited(cx) {
    this.dirty = true;
    if (this.status !== "merged") this.status = "unsaved";
    const tick = ++this.tick;
    cx.spawn(async (cx) => {
      await cx.sleep(SAVE_DELAY);
      if (tick === this.tick) await this.write(cx);
    });
  }

  // Writes the buffer if it changed, again while keys keep changing it. A
  // write refused because the file changed merges that change in first.
  async write(cx) {
    if (!this.file || this.writing) return;
    this.writing = true;
    try {
      for (let round = 0; round < 5; round++) {
        const text = this.vim.text;
        if (text === this.disk && this.raw != null) break;
        if (this.status !== "merged") this.status = "saving";
        const out = this.toDisk(text);
        try {
          await writeTextFile(this.file, out, this.raw);
          this.raw = out;
          this.disk = text;
        } catch (e) {
          let raw = null;
          try { raw = await readTextFile(this.file); } catch { /* unreadable: the next round fails too */ }
          if (raw == null && this.raw == null) throw e;
          const theirs = raw == null ? "" : raw.replace(/\r\n/g, "\n");
          const merged = merge3(this.disk ?? "", this.vim.text, theirs);
          this.raw = raw;
          this.disk = raw == null ? null : theirs;
          if (merged == null) {
            this.take(theirs, cx);
            notify({ title: "Markdown", body: `${basename(this.file)} changed on disk where you were editing: the file's version is shown (u brings yours back).`, level: "warning" });
            break;
          }
          this.take(merged, cx);
        }
      }
      this.dirty = this.vim.text !== this.disk;
      if (!this.dirty) this.status = "saved";
    } catch (e) {
      this.status = "error";
      notify({ title: "Markdown", body: `Couldn't save ${basename(this.file)}: ${message(e)}`, level: "error" });
    }
    this.writing = false;
    cx.notify();
  }

  // ---- the navigator -----------------------------------------------------------------

  listFiles(cx) {
    const root = this.root;
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = await exec("fd", ["--type", "f", "--extension", "md", "--extension", "markdown", "--extension", "mdx", "--hidden", "--exclude", ".git", "--max-results", String(LIST_MAX), "--color", "never"], { cwd: root, timeout: 15000 });
        if (r.code === 0) out = r.stdout;
      } catch { /* no fd: find below */ }
      if (out == null) {
        try {
          const r = await exec("find", [".", "-type", "f", "(", "-name", "*.md", "-o", "-name", "*.markdown", "-o", "-name", "*.mdx", ")", "-not", "-path", "*/.git/*", "-not", "-path", "*/node_modules/*"], { cwd: root, timeout: 15000 });
          out = r.stdout;
        } catch (e) { out = ""; this.listError = message(e); }
      }
      if (root !== this.root) return;
      this.files = out.split("\n").map((l) => l.trim().replace(/^\.\//, "")).filter(Boolean).slice(0, LIST_MAX);
      this.tree = fileTree(this.files.map((path) => ({ path })));
      cx.notify();
    });
  }

  // The folder's files followed while the navigator could show them (a home folder is too much to watch).
  watchTree(cx) {
    if (!this.root || this.root === home() || this.root === "/") return;
    const root = this.root;
    cx.spawn(async (cx) => {
      for (;;) {
        if (this.closed || root !== this.root) return;
        const w = (this.treeWatch = watchFolder(root));
        let changed;
        try { changed = await w; } catch { return; }
        if (this.closed) return;
        if (!changed.some((p) => EXT.test(p) || p === root || !/\.[^/]*$/.test(p))) continue;
        const tick = (this.treeTick = (this.treeTick ?? 0) + 1);
        await cx.sleep(400);
        if (tick === this.treeTick) this.listFiles(cx);
      }
    });
  }

  // The navigator's rows: the tree, or the files matching the filter.
  treeList() {
    if (!this.files) return [];
    const q = this.filterField.value().trim();
    if (q) return fuzzy(this.files, q).slice(0, 300).map((path) => ({ kind: "file", name: path, path, depth: 0 }));
    return treeRows(this.tree ?? [], this.treeFolded);
  }

  // The highlighted row: the one picked with j / k, else the open file.
  treeIndex() {
    const rows = this.treeList();
    if (this.treeSel != null) {
      const k = rows.findIndex((r) => r.path === this.treeSel);
      if (k >= 0) return k;
    }
    const rel = this.relPath();
    const k = rows.findIndex((r) => r.path === rel);
    return k >= 0 ? k : 0;
  }

  relPath() {
    if (!this.file) return null;
    return this.root && this.file.startsWith(this.root + "/") ? this.file.slice(this.root.length + 1) : this.file;
  }

  toggleTree(cx) {
    this.treeOpen = !this.treeOpen || !this.file;
    setShared("markdown.tree", this.treeOpen);
    this.area = this.treeOpen ? "tree" : "doc";
    this.takeKeys();
    cx.notify();
  }

  // ctrl-h / ctrl-l: between the navigator and the document, else to the pane there.
  sideKey(dir, cx) {
    if (dir < 0 && this.area === "doc" && this.treeOpen) this.area = "tree";
    else if (dir > 0 && this.area === "tree" && this.file) this.area = "doc";
    else { run("pane.go", { direction: dir < 0 ? "left" : "right" }); return; }
    this.takeKeys();
    cx.notify();
  }

  treeKey(e, cx) {
    const k = e.keystroke, ch = typed(e);
    const rows = this.treeList();
    if (!rows.length) return ch === "/" ? (this.openFilter(cx), true) : false;
    let i = this.treeIndex();
    const r = rows[i];
    const pick = (j) => { this.treeSel = rows[Math.max(0, Math.min(rows.length - 1, j))].path; this.treeScroll.reveal(Math.max(0, Math.min(rows.length - 1, j)), { margin: 8 }); };
    switch (ch ?? k) {
      case "j": case "down": pick(i + 1); break;
      case "k": case "up": pick(i - 1); break;
      case "g": pick(0); break;
      case "G": pick(rows.length - 1); break;
      case "enter": case "o": case "l": case "right":
        if (r.kind === "dir") { if (!this.treeFolded.delete(r.path) && (k === "enter" || ch === "o")) this.treeFolded.add(r.path); }
        else this.openFile(r.path, cx);
        break;
      case "h": case "left":
        if (r.kind === "dir" && r.open) this.treeFolded.add(r.path);
        else {
          const parent = rows.slice(0, i).reverse().find((x) => x.kind === "dir" && x.depth < r.depth);
          if (parent) pick(rows.indexOf(parent));
        }
        break;
      case "/": this.openFilter(cx); break;
      case "escape": if (this.file) { this.area = "doc"; this.takeKeys(); } break;
      case "?": this.keysOpen = !this.keysOpen; break;
      case "r": this.listFiles(cx); break;
      default: return false;
    }
    cx.notify();
    return true;
  }

  openFilter(cx) {
    this.opening = Date.now();
    this.treeOpen = true;
    this.area = "tree";
    this.filterField.focus();
    cx.notify();
  }

  closeFilter(cx, clear = false) {
    if (clear) this.filterField.set_value("");
    this.filtering = false;
    this.filterField.blur();
    this.takeKeys();
    cx.notify();
  }

  // ---- keys -------------------------------------------------------------------------

  takeKeys() {
    if (this.searching) this.findField.focus();
    else if (this.filtering) this.filterField.focus();
    else this.handle.focus();
  }

  onKey(e, cx) {
    const k = e.keystroke;
    if (this.searching) {
      if (k === "escape") { this.closeSearch(true, cx); cx.stop_propagation(); }
      return;
    }
    if (this.filtering) {
      const rows = this.treeList();
      if (k === "escape") { this.closeFilter(cx, true); cx.stop_propagation(); }
      else if (k === "down" || k === "ctrl-n") { this.treeSel = rows[Math.min(rows.length - 1, this.treeIndex() + 1)]?.path ?? null; cx.notify(); cx.stop_propagation(); }
      else if (k === "up" || k === "ctrl-p") { this.treeSel = rows[Math.max(0, this.treeIndex() - 1)]?.path ?? null; cx.notify(); cx.stop_propagation(); }
      return;
    }
    if (this.keysOpen && k === "escape") { this.keysOpen = false; cx.notify(); cx.stop_propagation(); return; }
    if (this.area === "tree" || !this.file) {
      if (this.treeKey(e, cx)) cx.stop_propagation();
      return;
    }
    if (this.docKey(e, cx)) cx.stop_propagation();
  }

  docKey(e, cx) {
    const k = e.keystroke, v = this.vim;
    if (this.status === "loading") return false;
    if (k === "cmd-v") { this.after(v.paste(cx.read_from_clipboard() ?? ""), cx); return true; }
    if (k === "cmd-c" && (v.mode === "visual" || v.mode === "vline")) { this.after(v.key("y", "y"), cx); return true; }
    if (k === "cmd-s") { cx.spawn(async (cx) => this.write(cx)); return true; }
    if (k.startsWith("cmd-") && !(v.mode === "insert" && ["cmd-left", "cmd-right", "cmd-backspace"].includes(k))) return false;
    this.after(v.key(k, typed(e)), cx);
    return true;
  }

  // What a key did, for the view: saving, the clipboard, scrolling.
  after(fx, cx) {
    if (fx.yank != null && fx.yank !== "") cx.write_to_clipboard(fx.yank);
    if (fx.changed) this.edited(cx);
    if (fx.flush && this.dirty) { this.tick++; cx.spawn(async (cx) => this.write(cx)); }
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

  // gx: the link at `off` (a markdown link, an autolink or a bare URL).
  linkAt(off, cx) {
    const m = this.vim.m, line = lineOf(m, off), text = m.lines[line], col = off - m.starts[line];
    const pats = [/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, /<((?:https?|mailto):[^>\s]+)>/g, /\b(https?:\/\/[^\s)>\]]+)/g];
    for (const re of pats) {
      for (const hit of text.matchAll(re)) {
        if (col >= hit.index && col < hit.index + hit[0].length) { this.follow(hit[1], cx); return; }
      }
    }
  }

  // A link: a web page opens in the browser, a markdown file in this tab.
  follow(url, cx) {
    if (/^(https?|mailto):/i.test(url)) { cx.open_url(url); return; }
    const [path, frag] = url.split("#");
    if (!path) return;
    let abs = decodeURIComponent(path);
    if (!abs.startsWith("/")) abs = `${dirname(this.file ?? this.root + "/x")}/${abs}`;
    abs = abs.split("/").reduce((acc, part) => (part === ".." ? acc.slice(0, -1) : part === "." || part === "" ? acc : [...acc, part]), []).join("/");
    abs = "/" + abs;
    if (EXT.test(abs)) this.openFile(abs, cx, /^L?\d+$/.test(frag ?? "") ? Number(frag.replace("L", "")) : null);
    else exec("open", [abs]).catch(() => {});
  }

  // ---- mouse ------------------------------------------------------------------------

  // A press on a block: the cursor to about where it landed (TextView doesn't
  // say which character), refined by a selection if one follows.
  pressed(it, e, cx) {
    this.area = "doc";
    this.handle.focus();
    const v = this.vim, m = v.m;
    if (it.blank != null) { v.click(m.info[it.blank].ins); cx.notify(); return; }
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
      v.click(q ? q.off : m.info[it.row].ins);
      cx.notify();
      return;
    }
    const lines = [];
    for (let i = b.from; i < b.to; i++) if (m.info[i].nav && positions(m, i).length) lines.push(i);
    if (!lines.length) { v.click(m.starts[b.from]); cx.notify(); return; }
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
    v.click(off);
    cx.notify();
  }

  // A drag or a double-click in a block: a Visual selection over it.
  selected(r, sel, cx) {
    if (!sel?.range) return;
    const a = r.toSource(sel.range.start), b = r.toSource(sel.range.end);
    this.vim.click(a, b > a ? b : null);
    this.area = "doc";
    this.handle.focus();
    cx.notify();
  }

  // ---- what's drawn ------------------------------------------------------------------

  // The blocks, and a stand-in for the empty line the cursor is on outside them.
  // A table is a row per item (its header with the delimiter row), so each is measured.
  buildItems() {
    const m = this.vim.m;
    this.colWidth = Math.max(200, Math.min(COLUMN, (this.scroll.width || COLUMN + 2 * PAD) - 2 * PAD));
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
    this.cols ??= new Map();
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
      here = true;
      const text = FILL + SPOT;
      content = TextView.markdown("md-blank", text).highlight_range(FILL.length, text.length, v.mode === "insert" ? c.insert : c.cursor);
    } else if (it.row != null) {
      here = li.block === it.bi && line >= it.from && line < it.to;
      content = this.rowView(it, i, here, t, c);
    } else {
      const b = m.blocks[it.bi];
      here = li.block === it.bi;
      const { inject, cursor } = here ? this.marks(b) : {};
      const r = renderBlock(m, it.bi, inject);
      content = this.textView("md-tv-" + i, r, b.start, b.end, cursor, c);
    }
    const h = this.height(it) - this.gap(it);
    const n = this.span(it);
    const gutter = here && v.mode !== "insert";
    const sel = v.selectedLines();
    const inSel = sel && it.from <= sel[1] && it.to - 1 >= sel[0];
    return h_flex().id("md-item-" + i).w_full().justify_center()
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
      .on_link_click((url, cx) => this.follow(url, cx));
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
        return box.child(this.textView(`md-tv-${i}-${k}`, r, cell.a, cell.b, cursor, c));
      }));
  }

  docView(t) {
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
    return v_flex().flex_1().min_w(0).h_full().pt(16)
      .child(this.scroll.view(t, (i) => this.blockItem(items[i], i, t, c)));
  }

  treePanel(t) {
    const rows = this.treeList();
    const at = this.treeIndex();
    const rel = this.relPath();
    const focusedHere = this.area === "tree" || !this.file;
    this.treeScroll.measure(rows.map(() => TREE_ROW));
    const row = (r, k) => {
      const on = k === at;
      const base = h_flex().id(`md-t-${r.path}`).h(TREE_ROW).w_full().flex_none().pr(8).gap(6).items_center().rounded(6).cursor_pointer().relative()
        .when(on, (el) => el.bg(focusedHere ? t.selected : t.hover))
        .hover((s) => s.bg(on ? t.selected : t.hover));
      if (r.kind === "dir") {
        return base.pl(8 + r.depth * 16).text_color(t.muted)
          .on_click((_e, cx) => { cx.stop_propagation(); this.treeSel = r.path; if (!this.treeFolded.delete(r.path)) this.treeFolded.add(r.path); cx.notify(); })
          .child(svg(`${ICON}/${r.open ? "chevron-down" : "chevron-right"}.svg`).size(12).flex_none())
          .child(svg(`${ICON}/${r.open ? "folder-open" : "folder"}.svg`).size(14).flex_none())
          .child(div().min_w(0).truncate().text_color(t.foreground).child(r.name));
      }
      const open = r.path === rel;
      return base.pl(26 + r.depth * 16).text_color(t.muted)
        .when(open, (el) => el.child(div().absolute().left(0).top(6).w(3).h(TREE_ROW - 12).rounded(2).bg(t.accent)))
        .on_click((_e, cx) => { cx.stop_propagation(); this.treeSel = r.path; this.openFile(r.path, cx); })
        .child(svg(`${ICON}/markdown.svg`).size(14).flex_none())
        .child(div().min_w(0).truncate().text_color(open ? t.foreground : t.muted).when(open, (el) => el.font_medium()).child(r.name));
    };
    const folder = (this.root ?? this.cwd ?? "").split("/").filter(Boolean).pop() ?? "/";
    return v_flex().id("md-tree").w(TREE).flex_none().h_full().border_r(1).border_color(t.border).bg(t.chrome)
      .on_mouse_down("left", (_e, cx) => { this.area = "tree"; this.takeKeys(); cx.notify(); })
      .child(h_flex().h(36).px(12).gap(8).items_center().flex_none()
        .child(svg(`${ICON}/folder.svg`).size(14).flex_none().text_color(t.dim))
        .child(div().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(folder))
        .child(div().flex_1())
        .child(div().text_size(11.5).text_color(t.dim).child(this.files ? `${this.files.length}${this.files.length >= LIST_MAX ? "+" : ""}` : "")))
      .child(h_flex().h(30).mx(8).mb(6).px(8).flex_none().rounded(6).border_1().border_color(this.filtering ? t.accent : t.input).items_center()
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.openFilter(cx); })
        .child(Input.new(this.filterField).flex_1().min_w(0).text_size(12.5)))
      .child(this.files == null
        ? div().p(12).text_size(12.5).text_color(t.dim).child("Looking for markdown files…")
        : !rows.length
          ? div().p(12).text_size(12.5).text_color(t.dim).child(this.filterField.value() ? "No file matches." : "No markdown files here.")
          : v_flex().flex_1().min_h(0).px(6).child(this.treeScroll.view(t, (k) => row(rows[k], k))));
  }

  emptyState(t) {
    return v_flex().flex_1().items_center().justify_center().gap(10).p(24)
      .child(svg(`${ICON}/markdown.svg`).size(36).text_color(t.dim))
      .child(div().text_size(13).text_color(t.muted).child(this.error ? `Couldn't open ${basename(this.file ?? "")}: ${this.error}` : this.file ? "Loading…" : "Pick a file: j / k, ↵, or / to filter"));
  }

  statusText() {
    return { loading: "Loading…", saving: "Saving…", saved: "Saved", unsaved: "Edited", merged: "Merged a change on disk", deleted: "Deleted on disk", new: "New file", error: "Not saved" }[this.status] ?? "";
  }

  modeText() {
    return { normal: "NORMAL", insert: "INSERT", visual: "VISUAL", vline: "V-LINE" }[this.vim.mode];
  }

  // The bar when github-pane doesn't draw it: file, mode, save state.
  ownBar(t) {
    return h_flex().h(32).px(12).gap(8).items_center().flex_none().border_b(1).border_color(t.border).bg(t.chrome).text_size(12)
      .child(div().id("md-own-tree").cursor_pointer().on_mouse_down("left", stop).on_click((_e, cx) => this.toggleTree(cx))
        .child(svg(`${ICON}/sidebar.svg`).size(14).text_color(this.treeOpen ? t.foreground : t.dim)))
      .child(svg(`${ICON}/markdown.svg`).size(14).flex_none().text_color(t.dim))
      .child(div().min_w(0).truncate().text_color(t.foreground).child(this.relPath() ?? "Markdown"))
      .child(div().flex_1())
      .child(div().text_color(t.dim).child(this.statusText()))
      .when(Boolean(this.file), (el) => el.child(div().px(6).rounded(4).bg(t.raised).text_size(11).font_semibold().text_color(this.vim.mode === "insert" ? t.accent : t.muted).child(this.modeText())));
  }

  keysList(t) {
    return v_flex().w(460).p(8).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .on_mouse_down("left", stop)
      .child(div().px(6).pb(4).text_size(11.5).font_semibold().text_color(t.dim).child("Keys"))
      .children(KEYS.map(([key, what]) => h_flex().h(24).px(6).gap(10).items_center()
        .child(div().w(150).flex_none().text_size(12).text_color(t.foreground).child(key))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(what))));
  }

  searchBar(t) {
    return h_flex().absolute().bottom(12).right(16).w(340).h(34).px(10).gap(8).items_center().rounded(8).border_1().border_color(t.accent).bg(t.popover).shadow_lg()
      .child(div().text_size(13).text_color(t.dim).child("/"))
      .child(Input.new(this.findField).flex_1().min_w(0).text_size(13))
      .child(div().text_size(11.5).text_color(t.dim).child(this.vim.pattern ? String(this.vim.matches().length) : ""));
  }

  // ---- the header bar and the timer ---------------------------------------------------

  // github-pane draws this pane's bar from "markdown.bar" and hands clicks back through "markdown.do".
  hostBar(cx) {
    if (!this.tab || !this.hosted) return;
    const bar = { file: this.relPath(), folder: (this.root ?? this.cwd ?? "").split("/").filter(Boolean).pop() ?? "", mode: this.file ? this.modeText() : null, status: this.statusText(), tree: this.treeOpen, keys: this.keysOpen };
    const text = JSON.stringify(bar);
    if (text !== this.barText) {
      this.barText = text;
      setShared("markdown.bar", { ...(shared("markdown.bar") ?? {}), [this.tab]: bar });
    }
    const a = shared("markdown.do")?.[this.tab];
    if (a && a.at > (this.lastAction ?? this.started)) {
      this.lastAction = a.at;
      if (a.action === "tree") this.toggleTree(cx);
      else if (a.action === "keys") this.keysOpen = !this.keysOpen;
      cx.notify();
    }
  }

  tickle(cx) {
    if (this.closed) return;
    this.hosted = hostedBar();
    this.publish();
    this.hostBar(cx);
    // Showing this pane (its tab selected, or moved to) gives it the keyboard.
    const f = focused();
    const shown = Boolean(this.tab) && f?.tab === this.tab && panes().find((p) => p.pane === f.pane)?.mod === "markdown";
    if (shown && !this.shown) this.takeKeys();
    this.shown = shown;
    // Another opening of this file asked for a line here.
    const g = shared("markdown.goto")?.[this.tab];
    if (g && g.at > (this.lastGoto ?? this.started)) {
      this.lastGoto = g.at;
      if (g.line && this.file) {
        const v = this.vim;
        if (v.mode === "insert") v.leaveInsert();
        v.mode = "normal";
        v.cur = v.snap(v.m.starts[v.lineNumber(g.line)] ?? 0);
        this.reveal(true);
        cx.notify();
      }
    }
  }

  render(cx) {
    const t = theme();
    if (this.overlay) return div();
    const showTree = this.treeOpen || !this.file;
    const body = h_flex().flex_1().min_h(0).w_full()
      .when(showTree, (el) => el.child(this.treePanel(t)))
      .child(!this.file || this.status === "loading" || this.error ? this.emptyState(t) : this.docView(t));
    return v_flex().id("md-root").size_full().relative().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_size_change((_s, cx) => cx.notify())
      .when(!this.hosted, (el) => el.child(this.ownBar(t)))
      .child(body)
      .when(this.searching, (el) => el.child(this.searchBar(t)))
      .when(this.keysOpen, (el) => el.child(div().absolute().top(12).right(16).child(this.keysList(t))));
  }
}
