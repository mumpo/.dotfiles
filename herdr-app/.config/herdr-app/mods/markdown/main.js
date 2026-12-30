// A markdown file as a tab, rendered as it reads and edited in place with
// vim's modes: the cursor walks the rendered text (markup is skipped), and
// typing in a table cell, a list item or a heading keeps it one. Every
// change is saved a moment later (no :w), and a change on disk (an agent
// editing the file) is merged in, keeping the cursor and the view where
// they were.
//
// The document itself is editor/ (MarkdownEditor: drawing, keys, the mouse,
// search, the "/" menu), shared with the dashboard's task notes; this file is
// the tab around it: the file, the navigator and the bar.
//
// A navigator on the left (ctrl-b) lists the folder's markdown files; with
// no file open it's all there is. ctrl-h / ctrl-l move between it and the
// document (else to the pane there).
//
// Opened through `mod.open {name: "markdown"}` (an invisible overlay copy
// that opens a new tab on the focused place's folder), `md-open`, or a
// cmd-click on a .md path in a terminal (link.js).

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, layout, nextCommand, notify, panes, props, readTextFile, run, setShared, shared, spaces, theme, watchFolder, writeTextFile } from "herdr";
import { Scroller } from "./editor/scroller.js";
import { MarkdownEditor, typed } from "./editor/editor.js";
import { merge3 } from "./editor/remap.js";
import { fileTree, treeRows } from "./tree.js";
import { basename, dirname, openTab, rootOf } from "./open.js";

const ICON = "mods/markdown";
const TREE = 260;
const TREE_ROW = 28;
const SAVE_DELAY = 300;
const LIST_MAX = 5000;
const EXT = /\.(md|markdown|mdx)$/i;
// What `?` lists besides the editor's keys.
const NAV_KEYS = [
  ["ctrl-b  ctrl-h  ctrl-l", "Navigator: show, go to it, back"],
  ["?", "These keys"],
];

const message = (e) => String(e?.message ?? e);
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
    this.editor = new MarkdownEditor({
      id: "md",
      handle: this.handle,
      keys: NAV_KEYS,
      onChange: (cx) => this.edited(cx),
      onFlush: (cx) => { if (this.dirty) { this.tick++; cx.spawn(async (cx) => this.write(cx)); } },
      onSave: (cx) => cx.spawn(async (cx) => this.write(cx)),
      onLink: (url, cx) => this.follow(url, cx),
      onActivate: () => { this.area = "doc"; },
    });
    this.raw = null; // the file as last read or written (null: not on disk)
    this.disk = null; // the same, with \n line ends
    this.eol = "\n";
    this.dirty = false;
    this.writing = false;
    this.tick = 0;
    this.status = this.file ? "loading" : "";
    this.error = null;
    this.gen = 0;
    this.treeScroll = new Scroller("md-tree");
    this.area = this.file ? "doc" : "tree";
    this.treeOpen = !this.file || (shared("markdown.tree") ?? false);
    this.files = null;
    this.treeFolded = new Set();
    this.treeSel = null;
    this.filtering = false;
    this.started = Date.now();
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
      try { await writeTextFile(this.file, this.toDisk(this.editor.text), this.raw); } catch { /* the file changed: theirs stays */ }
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
    this.editor.load(this.disk ?? "", line);
    this.dirty = false;
    this.status = raw == null && !this.error ? "new" : "saved";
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
    if (text === this.editor.text) { this.dirty = false; this.status = "saved"; cx.notify(); return; }
    if (!this.dirty || base == null) {
      this.editor.take(text, cx);
      this.status = "saved";
    } else {
      const merged = merge3(base, this.editor.text, text);
      if (merged == null) {
        this.editor.take(text, cx);
        this.dirty = false;
        this.status = "saved";
        notify({ title: "Markdown", body: `${basename(this.file)} changed on disk where you were editing: the file's version is shown (u brings yours back).`, level: "warning" });
      } else {
        this.editor.take(merged, cx);
        this.status = "merged";
        this.edited(cx);
      }
    }
    cx.notify();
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
        const text = this.editor.text;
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
          const merged = merge3(this.disk ?? "", this.editor.text, theirs);
          this.raw = raw;
          this.disk = raw == null ? null : theirs;
          if (merged == null) {
            this.editor.take(theirs, cx);
            notify({ title: "Markdown", body: `${basename(this.file)} changed on disk where you were editing: the file's version is shown (u brings yours back).`, level: "warning" });
            break;
          }
          this.editor.take(merged, cx);
        }
      }
      this.dirty = this.editor.text !== this.disk;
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
      case "?": this.editor.keysOpen = !this.editor.keysOpen; break;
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
    if (this.editor.takeKeys()) return;
    if (this.filtering) this.filterField.focus();
    else this.handle.focus();
  }

  onKey(e, cx) {
    const k = e.keystroke;
    if (this.editor.searching) {
      if (this.editor.key(e, cx)) cx.stop_propagation();
      return;
    }
    if (this.filtering) {
      const rows = this.treeList();
      if (k === "escape") { this.closeFilter(cx, true); cx.stop_propagation(); }
      else if (k === "down" || k === "ctrl-n") { this.treeSel = rows[Math.min(rows.length - 1, this.treeIndex() + 1)]?.path ?? null; cx.notify(); cx.stop_propagation(); }
      else if (k === "up" || k === "ctrl-p") { this.treeSel = rows[Math.max(0, this.treeIndex() - 1)]?.path ?? null; cx.notify(); cx.stop_propagation(); }
      return;
    }
    if (this.editor.keysOpen && k === "escape") { this.editor.keysOpen = false; cx.notify(); cx.stop_propagation(); return; }
    if (this.area === "tree" || !this.file) {
      if (this.treeKey(e, cx)) cx.stop_propagation();
      return;
    }
    if (this.status !== "loading" && this.editor.key(e, cx)) cx.stop_propagation();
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

  // ---- what's drawn ------------------------------------------------------------------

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

  // The bar when github-pane doesn't draw it: file, mode, save state.
  ownBar(t) {
    return h_flex().h(32).px(12).gap(8).items_center().flex_none().border_b(1).border_color(t.border).bg(t.chrome).text_size(12)
      .child(div().id("md-own-tree").cursor_pointer().on_mouse_down("left", stop).on_click((_e, cx) => this.toggleTree(cx))
        .child(svg(`${ICON}/sidebar.svg`).size(14).text_color(this.treeOpen ? t.foreground : t.dim)))
      .child(svg(`${ICON}/markdown.svg`).size(14).flex_none().text_color(t.dim))
      .child(div().min_w(0).truncate().text_color(t.foreground).child(this.relPath() ?? "Markdown"))
      .child(div().flex_1())
      .child(div().text_color(t.dim).child(this.statusText()))
      .when(Boolean(this.file), (el) => el.child(div().px(6).rounded(4).bg(t.raised).text_size(11).font_semibold().text_color(this.editor.mode === "insert" ? t.accent : t.muted).child(this.editor.modeText())));
  }

  // ---- the header bar and the timer ---------------------------------------------------

  // github-pane draws this pane's bar from "markdown.bar" and hands clicks back through "markdown.do".
  hostBar(cx) {
    if (!this.tab || !this.hosted) return;
    const bar = { file: this.relPath(), folder: (this.root ?? this.cwd ?? "").split("/").filter(Boolean).pop() ?? "", mode: this.file ? this.editor.modeText() : null, status: this.statusText(), tree: this.treeOpen, keys: this.editor.keysOpen };
    const text = JSON.stringify(bar);
    if (text !== this.barText) {
      this.barText = text;
      setShared("markdown.bar", { ...(shared("markdown.bar") ?? {}), [this.tab]: bar });
    }
    const a = shared("markdown.do")?.[this.tab];
    if (a && a.at > (this.lastAction ?? this.started)) {
      this.lastAction = a.at;
      if (a.action === "tree") this.toggleTree(cx);
      else if (a.action === "keys") this.editor.keysOpen = !this.editor.keysOpen;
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
        this.editor.goto(g.line);
        cx.notify();
      }
    }
  }

  render(cx) {
    const t = theme();
    if (this.overlay) return div();
    const showTree = this.treeOpen || !this.file;
    const keys = this.editor.keysView(t);
    const body = h_flex().flex_1().min_h(0).w_full()
      .when(showTree, (el) => el.child(this.treePanel(t)))
      .child(!this.file || this.status === "loading" || this.error ? this.emptyState(t) : this.editor.view(t));
    return v_flex().id("md-root").size_full().relative().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_key_up((e) => { if (this.area === "doc") this.editor.keyUp(e); })
      .on_size_change((_s, cx) => cx.notify())
      .when(!this.hosted, (el) => el.child(this.ownBar(t)))
      .child(body)
      .when(Boolean(keys), (el) => el.child(div().absolute().top(12).right(16).child(keys)));
  }
}
