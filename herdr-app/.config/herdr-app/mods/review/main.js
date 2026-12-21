// A GitHub "Files changed" page as a tab: every file changed between a base
// and a head (default: the repo's default branch vs this working tree, from
// their merge base), each a card with its diff, split or unified. Comments go
// on lines (click a line number, shift-click to extend) or on whole files;
// "Send comments" puts them in a chat's composer. "Viewed" is remembered per
// file by a fingerprint of its diff, so it lapses when the file changes.
//
// Opened through `mod.open {name: "review"}` (an invisible overlay copy that
// opens a new Review tab on the focused place's repo), and drawn with
// the Scroller so rows keep ordinary click handlers.
//
// A file tree on the left, as on GitHub (tree.js; the bar's first button
// hides it, kept in shared "review.tree"): a click on a file goes to it and
// puts the cursor on its first change.
//
// Keys, vim-style, on a cursor (cursor.js) that a click on code also places
// (shift-click extends a Visual selection): h/j/k/l move (j/k cross into the
// next/previous file and stop on folds as a whole), ctrl-d/ctrl-u scroll
// half a page, tab/shift-tab jump between files, z unfolds (or opens a
// collapsed file), ctrl-c comments on the cursor's line, ctrl-h/ctrl-l
// switch halves of a split diff and ctrl-b shows or hides the file tree
// (keys.json's `mod:review`), ctrl-o opens
// the file in nvim in a new tab, ctrl-m toggles Viewed, ctrl-s sends the
// comments (to the one chat in this checkout, else ctrl-n / ctrl-p / Enter
// pick it from the list). `/` searches the
// shown lines as nvim does (search.js): Enter highlights the matches and
// goes to the next one, n / N move between them, Esc in the field clears it.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover, Input, InputState, ScrollHandle, Textarea, TextareaState } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, layout, nextCommand, notify, panes, props, readTextFile, run, setShared, settings, shared, spaces, theme, watchFolder, writeTextFile } from "herdr";
import { Scroller } from "./scroller.js";
import { githubColor, githubTheme } from "./github-theme.js";
import { repository } from "./git.js";
import { contextRows, fingerprint, gapAfter, gapBefore, pairRows, parsePatch, sliceSpans, wrapPoints } from "./diff.js";
import { TAB, expandTabs, highlight } from "./highlight.js";
import { byteCol, clampCol, firstChange, nearestAt, otherSide, resolve, step, stops, walk } from "./cursor.js";
import * as ed from "./edit.js";
import { formatComments, where } from "./format.js";
import { compile, markSpans, matchItems, nextMatch } from "./search.js";
import { fileTree, treeOrder, treeRows } from "./tree.js";

const ICON = "mods/review";
const UI = "Inter Variable";
const PAD = 16;
const ROW = 20;
const HEADER = 44;
const HUNK = 30;
const GAP = 14;
const END = 6;
const COMPOSER = 176;
// The file tree's width and row height.
const TREE = 280;
const TREE_ROW = 28;
const MARK = 18;
const CODE = 12;
// A code cell's width until the probe measures the code font's (JetBrains Mono's 0.6em).
const CELL = 7.2;
const PROBE = 200;
const STEP = 20;
// Diffs longer than this wait for "Load diff", as on GitHub.
const LARGE = 1500;
const WORKTREE = "Working tree";
// Files drawn per page; "Show more" adds another page.
const PAGE = 300;
// What `?` lists.
const KEYS = [
  ["j  k", "Next / previous line (a fold is one stop)"],
  ["h  l", "Column left / right"],
  ["ctrl-d  ctrl-u", "Half a page down / up"],
  ["tab  shift-tab", "Next / previous file"],
  ["ctrl-h  ctrl-l", "Old / new side, else the pane there"],
  ["ctrl-b", "Show / hide the file tree"],
  ["w  b  e  0  ^  $", "Word / line motions"],
  ["gg  G", "First / last line"],
  ["i  a  I  A  o  O", "Insert (working tree only): esc to leave"],
  ["x  dd  D  cc  C", "Delete / change"],
  ["yy  p  P", "Yank / put"],
  ["u  ctrl-r", "Undo / redo"],
  ["v  V", "Visual: y d x c, ctrl-c comments the lines"],
  ["z", "Show 20 more lines, or open a collapsed file"],
  ["ctrl-c", "Comment on the line (or the file)"],
  ["↵  shift-↵", "Save the comment / new line"],
  ["ctrl-m", "Toggle Viewed, then the next file"],
  ["ctrl-o", "Open in nvim at the cursor"],
  ["ctrl-s", "Send the comments (ctrl-n ctrl-p ↵ pick the chat)"],
  ["/", "Search (↵ to find, esc to clear)"],
  ["n  N", "Next / previous match"],
  ["r", "Refresh"],
  ["?", "These keys"],
  ["esc", "Close a comment, menu or this list"],
];

const token = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const short = (sha) => sha?.slice(0, 7) ?? null;
const message = (e) => String(e?.message ?? e);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const isDark = (hex) => {
  const n = parseInt(String(hex).slice(1, 7), 16);
  return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 128;
};
const alpha = (color, a) => String(color).slice(0, 7) + a;
const stop = (_e, cx) => cx.stop_propagation();

// Where the person is working: a chat pane's live folder, a review pane's
// repo, else the focused terminal's folder or the space's.
function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const modCwd = pane && !pane.terminal ? shared("chat.cwd")?.[pane.tab] ?? shared("review.root")?.[pane.tab] ?? shared("markdown.root")?.[pane.tab] : null;
  return { cwd: modCwd || pane?.cwd || f?.cwd || space?.folder || home(), on: space?.machine ?? null, space: space?.id ?? null };
}

// Whether the shown layout's pane header is github-pane, which draws this
// pane's bar in its row.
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

// The overlay copy: open a new Review tab on the focused place's repo.
async function openReview(overlay) {
  try {
    const { cwd, on, space } = location();
    let root = cwd;
    try { root = await repository(cwd, on).root(); } catch { /* not a repo: the tab says so */ }
    const slot = token();
    run("tab.new", { mod: "review", name: "Review " + slot, ...(space ? { space } : {}), props: { cwd: root, on, space, slot } });
  } catch (e) {
    notify({ title: "Review", body: message(e), level: "error" });
  } finally {
    closeOverlay(overlay);
  }
}

export default class Review extends View {
  init(_props, cx) {
    const p = props() || {};
    this.overlay = Boolean(p.overlay);
    this.slot = p.slot ?? null;
    this.space = p.space ?? focused()?.space ?? null;
    this.on = p.on ?? null;
    this.cwd = p.cwd || location().cwd;
    this.handle = cx.focus_handle();
    this.scroll = new Scroller("rv-scroll");
    this.cell = CELL;
    this.gen = 0;
    this.files = [];
    this.cmp = null;
    this.root = null;
    this.base = null;
    this.head = null; // null: the working tree
    this.want = { base: p.base ?? null, head: p.head ?? null }; // revs asked for through props, checked in start()
    this.branch = null;
    this.error = null;
    this.loading = false;
    this.open = new Map(); // path -> bool, over the default (open unless viewed)
    this.expanded = new Map(); // path -> {[hunk index | "tail"]: lines}
    this.forced = new Set(); // large diffs loaded anyway
    this.limit = PAGE;
    this.menu = null; // "base" | "head" | "send"
    this.sendSel = 0; // the send list's highlighted chat
    this.sendScroll = ScrollHandle.new();
    this.chatRoots = new Map(); // chat folder -> its git toplevel (null: none, undefined: looking)
    this.refs = null;
    this.composer = null; // {path, side, start, end, anchor, edit}
    this.cursor = null; // {path, key, i, side, want}
    this.keysOpen = false;
    this.mode = "normal"; // "normal" | "insert" | "visual" | "vline"
    this.pending = null; // the first key of d / c / y / g, waiting for its second
    this.anchor = null; // where Visual began: {path, key, want}
    this.sel = null; // the Visual selection: {path, cols: Map(stop key -> [from, to]), ...}
    this.ins = null; // Insert's place: {path, line (1-based), idx}
    this.register = null; // {linewise, text | lines}
    this.buffers = new Map(); // path -> {buf, disk, undo, redo, dirty, writing, tick}: files being edited
    this.loadingBuf = new Set();
    this.unreadable = new Set();
    this.started = Date.now();
    this.nav = [];
    this.items = [];
    this.sig = null;
    this.treeScroll = ScrollHandle.new();
    this.treeFolded = new Set(); // folders folded in the file tree
    this.refFilter = InputState.new({ placeholder: "Filter branches and commits, or type a revision" });
    this.refFilter.on("change", (_e, cx) => cx.notify());
    this.refFilter.on("submit", (_e, cx) => this.pickFirst(cx));
    this.search = null; // {pattern, re}: the highlighted search
    this.lastPattern = "";
    this.matches = [];
    this.matchAt = new Map(); // "<item>:<side>" -> [{col, len}]
    this.searching = false; // the search field has the keyboard
    this.findField = InputState.new({ placeholder: "Search" });
    this.findField.on("focus", (_e, cx) => { this.searching = true; cx.notify(); });
    this.findField.on("blur", (_e, cx) => { this.searching = false; cx.notify(); });
    this.findField.on("submit", (_e, cx) => this.commitSearch(cx));
    this.findField.on("change", (_e, cx) => {
      // The `/` that opened the field, if it was typed into it too.
      if (this.opening && Date.now() - this.opening < 50 && this.findField.value() === "/") this.findField.set_value("");
      this.opening = 0;
      cx.notify();
    });
    this.draft = TextareaState.new({ rows: 4, placeholder: "Leave a comment  (↵ to save, ⇧↵ for a new line, Esc to cancel)" });
    this.draft.set_rows(4);
    this.draft.on("submit", (e, cx) => {
      // Shift+Enter: the textarea has already typed the newline.
      if (e.shift) return;
      // Enter: take back out the newline the textarea typed, then save.
      if (!e.secondary) {
        const at = this.draft.selected_range().end, value = this.draft.value();
        if (value[at - 1] === "\n") {
          this.draft.set_value(value.slice(0, at - 1) + value.slice(at));
          this.draft.set_selected_range({ start: at - 1, end: at - 1 });
        }
      }
      this.saveComment(cx);
    });
    if (checking()) return;
    if (p.overlay) {
      cx.spawn(async () => openReview(p.overlay));
      return;
    }
    cx.spawn(async (cx) => this.identify(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.takeKeys();
        else if (c === "side-left") this.sideKey("old", cx);
        else if (c === "side-right") this.sideKey("new", cx);
        else if (c === "toggle-tree") this.toggleTree(cx);
      }
    });
    cx.spawn(async (cx) => this.start(cx));
    cx.timer.every(150, (cx) => this.tick(cx));
  }

  async close() {
    if (!this.tab) return;
    for (const key of ["review.root", "review.bar", "review.do"]) {
      const all = { ...(shared(key) ?? {}) };
      if (!(this.tab in all)) continue;
      delete all[this.tab];
      setShared(key, all);
    }
  }

  // The keyboard: the comment being written, else the cursor.
  takeKeys() {
    if (this.composer) this.draft.focus();
    else this.handle.focus();
  }

  // ---- identity: this tab's id, found by its launch name ----------------

  async identify(cx) {
    if (!this.slot) return;
    const marker = "Review " + this.slot;
    for (let attempt = 0; attempt < 40 && !this.tab; attempt++) {
      let list = spaces();
      if (attempt > 0) {
        try { list = JSON.parse((await exec("herdr-app", ["ls"])).stdout).spaces ?? list; } catch { /* keep spaces() */ }
      }
      const tabs = list.flatMap((s) => s.tabs ?? []);
      const named = tabs.find((t) => t.name === marker);
      this.tab = named?.id || tabs.find((t) => t.id === shared("review.tab." + this.slot))?.id;
      if (named) run("tab.rename", { id: named.id, name: "Review" });
      if (!this.tab) await cx.sleep(50);
    }
    if (!this.tab) return;
    setShared("review.tab." + this.slot, this.tab);
    this.publish();
  }

  publish() {
    if (!this.tab || !this.root || shared("review.root")?.[this.tab] === this.root) return;
    setShared("review.root", { ...(shared("review.root") ?? {}), [this.tab]: this.root });
  }

  // ---- loading ------------------------------------------------------------

  async start(cx) {
    try {
      this.root = await repository(this.cwd, this.on).root();
      this.git = repository(this.root, this.on);
      this.key = `${this.on ?? ""}:${this.root}`;
      const [base, branch, dirty, onBranch] = await Promise.all([
        this.git.defaultBase(), this.git.current(), this.git.dirty(),
        this.git.git(["symbolic-ref", "--quiet", "HEAD"], [0, 1]).then((out) => !!out.trim()),
      ]);
      this.branch = branch;
      // On a branch other than the default one, local changes are compared
      // against the branch itself, not the default branch.
      const isDefault = base === branch || base.endsWith(`/${branch}`);
      this.base = dirty && onBranch && !isDefault ? branch : base;
      // Revs asked for through props (`review-open`); a bad one is reported and the default stays.
      for (const which of ["base", "head"]) {
        const rev = this.want[which];
        if (!rev) continue;
        try { await this.git.resolve(rev); this[which] = rev; } catch (e) { notify({ title: "Review", body: `${which} "${rev}": ${message(e)}`, level: "error" }); }
      }
      this.publish();
      this.reload(cx);
      this.watch(cx);
    } catch (e) {
      this.loading = false;
      this.error = `${this.cwd} isn't a git repository (${message(e)})`;
      cx.notify();
    }
  }

  // A reload asked for while one runs waits for it (files that change all
  // the time would otherwise restart it forever); `fresh` (new refs)
  // supersedes it.
  reload(cx, fresh = false) {
    if (!this.git) return;
    if (this.loading && !fresh) { this.again = true; return; }
    this.again = false;
    const gen = ++this.gen;
    this.loading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const [cmp, branch] = await Promise.all([this.git.compare(this.base, this.head), this.git.current()]);
        if (gen !== this.gen) return;
        const before = new Map(this.files.map((f) => [f.path, f]));
        this.cmp = cmp;
        this.branch = branch;
        // A file with edits not written yet keeps what's on screen.
        this.files = treeOrder(cmp.files.map((f) => {
          const old = before.get(f.path), e = this.buffers.get(f.path);
          return old && e && (e.dirty || e.writing) ? old : this.prepare(f, old);
        }));
        this.error = null;
      } catch (e) {
        if (gen !== this.gen) return;
        this.error = message(e);
      }
      this.loading = false;
      this.dirty = true;
      this.flush(cx);
      if (!this.again) this.manual = false;
      if (this.again) this.reload(cx);
    });
  }

  // Parses a file's patch; keeps the previous load's text and colors when
  // the same versions are compared and the diff is the same.
  prepare(f, prev) {
    // The same file as last time: keep its object (and its cached rows).
    if (prev && prev.textKey && f.patch != null && prev.patch === f.patch && prev.textKey.startsWith(`${this.cmp?.from}|${this.cmp?.to}|`)) return prev;
    if (prev && f.untracked && f.patch == null && (f.blob ? prev.blob === f.blob : prev.untracked)) return prev;
    f.v = (this.ver = (this.ver ?? 0) + 1);
    if (f.patch == null) {
      // Not loaded yet (untracked): the blob id marks "Viewed"; a size known
      // from the previous load stays while the file is the same.
      const same = prev && prev.blob === f.blob;
      return { ...f, parsed: null, fp: f.blob ? `u${f.blob}` : null, add: same ? prev.add : f.add, binary: same ? prev.binary : f.binary, stat: same ? prev.stat : null };
    }
    const parsed = parsePatch(f.patch);
    const rows = parsed.hunks.reduce((n, h) => n + h.rows.length, 0);
    let maxLine = 1;
    for (const h of parsed.hunks) for (const r of h.rows) maxLine = Math.max(maxLine, r.o ?? 0, r.n ?? 0);
    const fp = f.untracked && f.blob ? `u${f.blob}` : fingerprint(f.patch);
    const textKey = `${this.cmp?.from}|${this.cmp?.to}|${fp}`;
    const add = f.add ?? parsed.hunks.reduce((n, h) => n + h.rows.filter((r) => r.k === "add").length, 0);
    const same = prev?.textKey === textKey;
    return { ...f, add, parsed, rows, fp, textKey, maxLine, hl: same ? prev.hl : null, newLines: same ? prev.newLines : null, textState: same ? prev.textState : null };
  }

  // Untracked files (and any the combined diff couldn't be matched to) get
  // their own `git diff` once they're on screen, four at a time. An
  // untracked file is sized first: a large one waits for "Load diff".
  fetchFile(f, cx) {
    if (f.parsed || f.fetching) return;
    if (f.untracked && f.stat && (f.binary || (f.add > LARGE && !this.forced.has(f.path)))) return;
    f.fetching = true;
    (this.queue ??= []).push(f);
    this.pump(cx);
  }

  pump(cx) {
    this.running ??= 0;
    while (this.running < 4 && this.queue.length) {
      const f = this.queue.shift();
      const cmp = this.cmp;
      this.running++;
      cx.spawn(async (cx) => {
        try {
          let next = f;
          if (f.untracked && !f.stat) {
            const stat = await this.git.untrackedStat(f).catch(() => ({ add: 0, binary: false }));
            next = { ...f, add: stat.add, binary: stat.binary, stat: true, v: (this.ver = (this.ver ?? 0) + 1) };
          }
          if (!(next.untracked && (next.binary || (next.add > LARGE && !this.forced.has(next.path))))) {
            const patch = await this.git.patch(cmp, next).catch((e) => { next.error = message(e); return ""; });
            next = this.prepare({ ...next, patch }, null);
          }
          // Kept only if a reload meanwhile still lists this same file.
          const i = this.files.findIndex((x) => x.path === f.path);
          if (i >= 0 && (cmp === this.cmp || this.files[i] === f)) this.files[i] = { ...next, fetching: false };
          else f.fetching = false;
          this.dirty = true;
        } catch {
          f.fetching = false;
        } finally {
          this.running--;
          this.pump(cx);
          cx.notify();
        }
      });
    }
  }

  // Both versions through bat for colors; the new side's lines also feed
  // "expand context". Without bat, the new text comes from git or the file.
  loadText(f, cx) {
    if (f.textState || !f.parsed || f.binary || f.parsed.binary || !this.cmp) return;
    f.textState = "loading";
    const cmp = this.cmp, gen = this.gen;
    cx.spawn(async (cx) => {
      const run1 = (side) => {
        const show = this.git.show(cmp, f, side);
        return show ? highlight({ cwd: this.root, on: this.on, show, name: f.path, size: 0 }) : Promise.resolve(null);
      };
      const [oldHl, newHl] = await Promise.all([run1("old"), run1("new")]);
      let newLines = newHl ? newHl.map((spans) => spans.map((s) => s[0]).join("")) : null;
      if (!newLines && this.git.show(cmp, f, "new")) {
        const text = await this.git.text(cmp, f, "new", this.root).catch(() => null);
        if (text != null) newLines = text.replace(/\n$/, "").split("\n").map(expandTabs);
      }
      f.hl = { old: oldHl, new: newHl };
      f.newLines = newLines;
      f.textState = "done";
      f.v = (this.ver = (this.ver ?? 0) + 1);
      if (gen === this.gen) this.dirty = true;
      cx.notify();
    });
  }

  // Local repos reload when their files, HEAD or refs change; remote ones
  // poll while the working tree is shown.
  watch(cx) {
    if (this.on) {
      cx.timer.every(15000, (cx) => { if (this.head === null) this.reload(cx); });
      return;
    }
    cx.spawn(async (cx) => {
      for (;;) {
        let changed;
        try {
          changed = await watchFolder(this.root);
        } catch {
          await cx.sleep(10000);
          this.reload(cx);
          continue;
        }
        const relevant = changed.filter((p) => !p.includes("/.git/") || /\/\.git\/(HEAD|packed-refs|refs\/)/.test(p));
        if (!relevant.length) continue;
        // What this pane just wrote is on screen already.
        const mine = (p) => {
          const e = this.buffers.get(p.startsWith(this.root + "/") ? p.slice(this.root.length + 1) : p);
          return Boolean(e && Date.now() - (e.wrote ?? 0) < 6000);
        };
        if (relevant.every(mine)) continue;
        await cx.sleep(2500);
        this.reload(cx);
      }
    });
  }

  async loadRefs(cx) {
    try { this.refs = await this.git.refs(); } catch (e) { this.refs = []; this.error = message(e); }
    cx.notify();
  }

  // ---- state --------------------------------------------------------------

  // shared() hands out a fresh copy on every call: read it once per render
  // (and after each write), and rebuild only when its text changes.
  readShared() {
    const comments = (this.key && shared("review.comments")?.[this.key]) || [];
    const viewed = (this.key && shared("review.viewed")?.[this.key]) || {};
    this.cache = { comments, viewed };
    return JSON.stringify([comments, viewed, shared("review.split") ?? true]);
  }

  comments() {
    return this.cache?.comments ?? [];
  }

  setComments(list) {
    const all = { ...(shared("review.comments") ?? {}) };
    if (list.length) all[this.key] = list;
    else delete all[this.key];
    setShared("review.comments", all);
    this.cache = { ...this.cache, comments: list };
    this.dirty = true;
  }

  viewedMap() {
    return this.cache?.viewed ?? {};
  }

  isViewed(f, map = this.viewedMap()) {
    return Boolean(f.fp) && map[f.path] === f.fp;
  }

  isOpen(f, map) {
    return this.open.has(f.path) ? this.open.get(f.path) : !this.isViewed(f, map);
  }

  setViewed(f, on, cx) {
    if (!f.fp) return;
    const all = { ...(shared("review.viewed") ?? {}) };
    const mine = { ...(all[this.key] ?? {}) };
    if (on) mine[f.path] = f.fp;
    else delete mine[f.path];
    all[this.key] = mine;
    setShared("review.viewed", all);
    this.cache = { ...this.cache, viewed: mine };
    this.open.delete(f.path);
    this.changed(cx);
  }

  split() {
    return this.splitView ?? true;
  }

  // Whether a file shows split: an added or deleted file has nothing on the
  // other side, so it's always unified.
  splitFor(f) {
    return this.split() && f?.status !== "A" && f?.status !== "D";
  }

  changed(cx) {
    this.dirty = true;
    this.flush(cx);
  }

  toggle(f, cx) {
    this.open.set(f.path, !this.isOpen(f, this.viewedMap()));
    this.changed(cx);
  }

  setAllOpen(open, cx) {
    for (const f of this.files) this.open.set(f.path, open);
    this.changed(cx);
  }

  expand(f, at, cx) {
    const e = { ...(this.expanded.get(f.path) ?? {}) };
    e[at] = (e[at] ?? 0) + STEP;
    this.expanded.set(f.path, e);
    this.loadText(f, cx);
    this.changed(cx);
  }

  async pick(which, rev, cx) {
    this.menu = null;
    this.takeKeys();
    if (rev !== null) {
      try { await this.git.resolve(rev); } catch (e) { notify({ title: "Review", body: message(e), level: "error" }); cx.notify(); return; }
    }
    if (which === "base") this.base = rev;
    else this.head = rev;
    this.resetView();
    this.reload(cx, true);
  }

  swap(cx) {
    if (this.head === null) return;
    [this.base, this.head] = [this.head, this.base];
    this.resetView();
    this.reload(cx, true);
  }

  resetView() {
    this.files = [];
    this.open.clear();
    this.expanded.clear();
    this.forced.clear();
    this.limit = PAGE;
    this.composer = null;
    this.cursor = null;
    this.mode = "normal";
    this.pending = this.anchor = this.sel = this.ins = null;
    this.scroll.top = 0;
    this.dirty = true;
  }

  // ---- comments -----------------------------------------------------------

  lineClick(f, side, line, extend, cx) {
    this.leaveModes(cx);
    const c = this.composer;
    if (extend && c && !c.edit && c.path === f.path && c.side === side) {
      c.start = Math.min(c.anchor, line);
      c.end = Math.max(c.anchor, line);
    } else {
      this.composer = { path: f.path, side, start: line, end: line, anchor: line, edit: null };
    }
    this.draft.focus();
    this.changed(cx);
  }

  fileComment(f, cx) {
    this.leaveModes(cx);
    if (!this.isOpen(f, this.viewedMap())) this.open.set(f.path, true);
    this.composer = { path: f.path, side: null, start: null, end: null, anchor: null, edit: null };
    this.draft.focus();
    this.changed(cx);
  }

  editComment(c, cx) {
    this.composer = { path: c.path, side: c.side, start: c.start, end: c.end, anchor: c.start, edit: c.id };
    this.draft.set_value(c.text);
    this.draft.set_selected_range({ start: c.text.length, end: c.text.length });
    this.draft.focus();
    this.changed(cx);
  }

  deleteComment(c, cx) {
    this.setComments(this.comments().filter((x) => x.id !== c.id));
    this.changed(cx);
  }

  cancelComposer(cx) {
    this.composer = null;
    this.draft.set_value("");
    this.draft.blur();
    this.handle.focus();
    this.changed(cx);
  }

  saveComment(cx) {
    const c = this.composer;
    const text = this.draft.value().trim();
    if (!c || !text) return;
    const list = this.comments();
    if (c.edit) this.setComments(list.map((x) => (x.id === c.edit ? { ...x, text } : x)));
    else {
      const f = this.files.find((x) => x.path === c.path);
      const quote = c.side == null || !f ? "" : this.quote(f, c.side, c.start, c.end);
      this.setComments([...list, { id: token(), path: c.path, side: c.side, start: c.start, end: c.end, text, quote }]);
    }
    this.cancelComposer(cx);
  }

  // The commented lines' text, from the diff (and expanded context).
  quote(f, side, start, end) {
    const lines = new Map();
    for (const h of f.parsed?.hunks ?? []) {
      for (const r of h.rows) {
        const n = side === "old" ? r.o : r.n;
        if (n != null && n >= start && n <= end) lines.set(n, r.text);
      }
    }
    const out = [];
    for (let n = start; n <= end && out.length < 40; n++) {
      const text = lines.get(n) ?? (side === "new" ? f.newLines?.[n - 1] : null);
      if (text != null) out.push(text);
    }
    return out.join("\n");
  }

  // The open chats working in this very checkout: a chat's folder counts by its
  // git toplevel, so a worktree's chats aren't the main repo's and the other
  // way round. This space's first. Chats are local only.
  chats() {
    if (!this.root || this.on) return [];
    const cwds = shared("chat.cwd") ?? {};
    const tabs = spaces().flatMap((s) => (s.tabs ?? []).map((t) => ({ ...t, spaceInfo: s })));
    const seen = new Set();
    const out = [];
    for (const p of panes().filter((p) => p.mod === "chat")) {
      if (seen.has(p.tab)) continue;
      seen.add(p.tab);
      const tab = tabs.find((t) => t.id === p.tab);
      const cwd = cwds[p.tab];
      if (!tab || !cwd || this.chatRoots.get(cwd) !== this.root) continue;
      out.push({ tab: p.tab, name: tab.name || "Chat", space: tab.spaceInfo, cwd });
    }
    const rank = (c) => (c.space.id === this.space ? 0 : 1);
    return out.sort((a, b) => rank(a) - rank(b));
  }

  // Each chat folder's git toplevel (null: not in a repo), looked up once per folder.
  resolveChats(cx) {
    if (this.on) return;
    for (const cwd of Object.values(shared("chat.cwd") ?? {})) {
      if (!cwd || this.chatRoots.has(cwd)) continue;
      this.chatRoots.set(cwd, undefined);
      cx.spawn(async (cx) => {
        let root = null;
        try { root = await repository(cwd).root(); } catch { /* not a repo */ }
        this.chatRoots.set(cwd, root);
        cx.notify();
      });
    }
  }

  // ctrl-s, or a click on the button: one chat gets the comments at once,
  // several open the list to pick from.
  sendNow(cx) {
    if (!this.comments().length) return;
    const chats = this.chats();
    if (chats.length === 1) this.send(chats[0], cx);
    else if (chats.length > 1) { this.menu = "send"; this.sendSel = 0; this.keysOpen = false; cx.notify(); }
  }

  // The open list's keys: ctrl-n / ctrl-p (or the arrows) move, enter sends.
  sendKey(k, cx) {
    const chats = this.chats();
    if (chats.length < 2) { this.closeMenu(cx); return true; }
    const n = chats.length;
    if (k === "ctrl-n" || k === "down") this.sendSel = (this.sendSel + 1) % n;
    else if (k === "ctrl-p" || k === "up") this.sendSel = (this.sendSel - 1 + n) % n;
    else if (k === "enter") { this.send(chats[Math.min(this.sendSel, n - 1)], cx); return true; }
    else if (k === "escape") { this.closeMenu(cx); return true; }
    else return false;
    this.sendScroll.scroll_to_item(this.sendSel);
    cx.notify();
    return true;
  }

  send(target, cx) {
    const comments = this.comments();
    if (!comments.length) return;
    const text = formatComments(comments, {
      base: this.base,
      head: this.head ?? `${this.branch ?? "HEAD"} (working tree)`,
      from: short(this.cmp?.from),
      to: short(this.cmp?.to),
      files: this.files.map((f) => f.path),
    });
    this.menu = null;
    // The chat takes it from shared "chat.inbox": by tab id, or by the slot
    // of the one opened here (props would bring it back on every start).
    const slot = token();
    const key = target ? target.tab : "slot:" + slot;
    setShared("chat.inbox", { ...(shared("chat.inbox") ?? {}), [key]: { text, at: Date.now() } });
    if (target) run("tab.select", { id: target.tab });
    else {
      const space = this.space ?? spaces().find((s) => s.active)?.id;
      run("tab.new", { mod: "chat", name: "Chat " + slot, ...(space ? { space } : {}), props: { space, cwd: this.root, slot } });
    }
    this.setComments([]);
    notify({ title: `Sent ${plural(comments.length, "comment")}`, body: target ? `To ${target.name}` : "To a new chat" });
    this.changed(cx);
  }

  // ---- keyboard cursor ----------------------------------------------------

  // Where the cursor is now: {fileIdx, stop} over `this.nav`, or null.
  here() {
    return this.cursor && this.nav.length ? resolve(this.nav, this.cursor) : null;
  }

  place(at, want = this.cursor?.want ?? 0) {
    const { stop } = at;
    this.cursor = { path: this.nav[at.fileIdx].path, key: stop.key, i: stop.i, side: stop.side ?? this.cursor?.side ?? "new", want };
  }

  // After a rebuild: the cursor back on its stop (its item may have moved),
  // or first placed on the first change once the first file has loaded. A
  // cursor waiting on a file's header goes to its first change when the
  // file opens or loads.
  settleCursor() {
    if (!this.nav.length) return;
    if (!this.cursor) {
      const file = this.nav[0];
      if (file.list[0].key === "head" && this.items[file.head + 1]?.text === "Loading…") return;
      this.place({ fileIdx: 0, stop: firstChange(file) }, 0);
      return;
    }
    const at = resolve(this.nav, this.cursor);
    // Just edited: the line this key names may not be in the diff yet.
    if (this.cursor.hold && at.stop.key !== this.cursor.key) { this.cursor.i = at.stop.i; return; }
    if (this.cursor.key === "head" && at.stop.key !== "head") at.stop = firstChange(this.nav[at.fileIdx]);
    this.place(at);
    this.updateSel();
  }

  showCursor() {
    this.scroll.stopGlide();
    this.scroll.reveal(this.cursor.i, { margin: 3 * ROW, marginTop: HEADER + 2 * ROW });
  }

  // A click on a line number puts the cursor there too.
  cursorTo(path, side, line) {
    const key = `${side === "old" ? "o" : "n"}:${line}`;
    const fileIdx = this.nav.findIndex((x) => x.path === path);
    const stop = this.nav[fileIdx]?.list.find((s) => s.key === key);
    if (stop) this.place({ fileIdx, stop }, 0);
  }

  // A click on a line's code puts the cursor on the character under the
  // pointer (`starts`: where the row's wrapped pieces begin). It leaves
  // Insert and Visual, unless shift extends the Visual selection.
  clickCode(it, row, side, starts, e, cx) {
    const pos = e.local_position;
    if (!pos) return;
    const zoom = settings().zoom ?? 1;
    const text = expandTabs(row.text);
    const piece = Math.max(0, Math.min(starts.length - 1, Math.floor(pos.y / zoom / ROW)));
    const end = (starts[piece + 1] ?? text.length + 1) - 1;
    const col = Math.max(starts[piece], Math.min(end, starts[piece] + Math.floor(pos.x / zoom / this.cell)));
    const key = side === "old" ? `o:${row.o}` : `n:${row.n}`;
    const fileIdx = this.nav.findIndex((x) => x.path === it.f.path);
    const stop = this.nav[fileIdx]?.list.find((s) => s.key === key);
    if (!stop) return;
    const visual = this.mode === "visual" || this.mode === "vline";
    if (this.mode === "insert") this.exitInsert(cx);
    else if (visual && !(e.modifiers?.shift && fileIdx === this.here()?.fileIdx)) this.leaveModes(cx);
    this.pending = null;
    this.place({ fileIdx, stop }, clampCol(text, col));
    this.updateSel();
    cx.notify();
  }

  // The character a key types (null for chords like ctrl-d).
  typed(e) {
    const c = e.key_char;
    return c && [...c].length === 1 && !/[\x00-\x1f\x7f]/.test(c) && !/^(ctrl|cmd)-/.test(e.keystroke) ? c : null;
  }

  // Returns false for keys it leaves alone.
  vimKey(e, cx) {
    const k = e.keystroke;
    const ch = this.typed(e);
    const at = this.here();
    if (!at) return false;
    const f = this.files[this.nav[at.fileIdx].fi];
    const visual = this.mode === "visual" || this.mode === "vline";
    if (this.pending) {
      const first = this.pending;
      this.pending = null;
      if (k === "escape") { cx.notify(); return true; }
      // d, c, y and g only mean something with their pair: another key drops them.
      this.pairKey(first, ch, at, f, cx);
      cx.notify();
      return true;
    }
    if (visual && this.visualKey(k, ch, at, f, cx)) {
      this.updateSel();
      cx.notify();
      return true;
    }
    if (!visual && this.normalKey(k, ch, at, f, cx)) {
      cx.notify();
      return true;
    }
    switch (k) {
      case "j":
      case "k": {
        const to = step(this.nav, at, this.cursor.side, this.split(), k === "j" ? 1 : -1);
        // A selection stays in its file, and a fold isn't part of it.
        if (to && (!visual || (to.fileIdx === at.fileIdx && to.stop.row))) { this.place(to); this.showCursor(); }
        break;
      }
      case "h":
      case "l": {
        if (!at.stop.row) break;
        const raw = this.rawOf(f, at.stop);
        const i = Math.min(this.idxOf(raw), Math.max(0, raw.length - 1));
        this.setIdx(raw, k === "l" ? Math.min(raw.length - 1, i + 1) : Math.max(0, i - 1));
        this.showCursor();
        break;
      }
      case "ctrl-d": this.halfPage(at, 1, cx); break;
      case "ctrl-u": this.halfPage(at, -1, cx); break;
      case "tab": this.jumpFile(at.fileIdx + 1, cx); break;
      case "shift-tab": this.jumpFile(at.fileIdx - 1, cx); break;
      case "z": this.unfold(at, f, cx); break;
      case "ctrl-c": this.commentAt(at, f, cx); break;
      case "ctrl-o": this.openInEditor(at, f); break;
      case "ctrl-m": this.toggleViewed(at, f, cx); break;
      case "n": this.searchJump(1); break;
      case "N":
      case "shift-n": this.searchJump(-1); break;
      default: return false;
    }
    if (visual) this.updateSel();
    this.warm(f, cx);
    cx.notify();
    return true;
  }

  // ---- modes ----------------------------------------------------------------

  // The raw text of a stop's line: the file's buffer when it has one (what
  // an edit works on), else what the row shows.
  rawOf(f, stop) {
    const e = this.buffers.get(f.path);
    const n = stop.key.startsWith("n:") ? Number(stop.key.slice(2)) : null;
    if (e && n != null && e.buf.lines[n - 1] != null) return e.buf.lines[n - 1];
    return stop.row?.text ?? "";
  }

  // The cursor's line number on the new side, else null.
  lineNo() {
    return this.cursor?.key.startsWith("n:") ? Number(this.cursor.key.slice(2)) : null;
  }

  idxOf(raw) {
    return ed.rawIndex(raw, this.cursor.want);
  }

  setIdx(raw, idx) {
    this.cursor.want = ed.displayCol(raw, idx);
  }

  // A Normal-mode move inside the line; w b e fall to the next / previous line at its ends.
  motion(c, at, f, cx) {
    const raw = this.rawOf(f, at.stop);
    const i = Math.min(this.idxOf(raw), Math.max(0, raw.length - 1));
    let to;
    switch (c) {
      case "0": to = 0; break;
      case "^": to = ed.firstNonBlank(raw); break;
      case "$": this.cursor.want = Number.MAX_SAFE_INTEGER; this.showCursor(); return;
      case "w": to = ed.wordFwd(raw, i); break;
      case "e": to = ed.wordEnd(raw, i); break;
      case "b": to = ed.wordBack(raw, i); break;
    }
    if (to == null) {
      // Past the line's last word: the next line's first, or the previous line's last.
      const next = step(this.nav, at, this.cursor.side, this.split(), c === "b" ? -1 : 1);
      const visual = this.mode === "visual" || this.mode === "vline";
      if (!next || !next.stop.row || (visual && next.fileIdx !== at.fileIdx)) return;
      this.place(next);
      const line = this.rawOf(this.files[this.nav[next.fileIdx].fi], next.stop);
      this.setIdx(line, c === "b" ? ed.wordBack(line, line.length) ?? 0 : c === "e" ? ed.wordEnd(line, -1) ?? 0 : ed.firstNonBlank(line));
    } else this.setIdx(raw, to);
    this.showCursor();
  }

  // gg / G
  edgeLine(last, cx) {
    const file = this.nav[last ? this.nav.length - 1 : 0];
    const list = walk(file, this.cursor.side, this.split());
    const stop = last ? list.at(-1) : list[0];
    if (!stop || (this.mode !== "normal" && file.path !== this.cursor.path)) return;
    this.place({ fileIdx: last ? this.nav.length - 1 : 0, stop });
    this.showCursor();
  }

  // Keys of Normal mode that aren't plain movement. Returns false for others.
  normalKey(k, ch, at, f, cx) {
    const c = ch ?? k;
    switch (c) {
      case "w": case "b": case "e": case "0": case "^": case "$": this.motion(c, at, f, cx); return true;
      case "G": this.edgeLine(true, cx); return true;
      case "d": case "c": case "y": case "g": this.pending = c; return true;
      case "v": case "V":
        if (!at.stop.row) return true;
        this.mode = c === "v" ? "visual" : "vline";
        this.anchor = { path: this.cursor.path, key: this.cursor.key, want: this.cursor.want };
        this.updateSel();
        return true;
      case "i": case "a": case "I": case "A": case "o": case "O": case "x": case "D": case "C": case "p": case "P": case "u": case "ctrl-r":
        this.editKey(c, at, f, cx);
        return true;
    }
    return false;
  }

  // dd cc yy gg
  pairKey(first, ch, at, f, cx) {
    if (first === "g") { if (ch !== "g") return false; this.edgeLine(false, cx); return true; }
    if (ch !== first) return false;
    this.editKey(first + first, at, f, cx);
    return true;
  }

  // Why the cursor's line can't be edited, or null if it can.
  noEdit(f) {
    if (this.head !== null) return "Editing needs the working tree: pick it as the compare side.";
    if (this.on) return "Editing isn't available in a remote space.";
    if (f.status === "D" || f.binary || f.parsed?.binary) return `${f.path} is ${f.status === "D" ? "deleted" : "binary"}: nothing to edit.`;
    if (this.unreadable.has(f.path)) return `${f.path} is too large or isn't text: it can't be edited here.`;
    if (this.lineNo() == null) return "Only lines of the new side can be edited.";
    return null;
  }

  denied(why) {
    const now = Date.now();
    if (now - (this.deniedAt ?? 0) < 3000) return;
    this.deniedAt = now;
    notify({ title: "Review", body: why, level: "error" });
  }

  // The file's buffer (read from disk once); calls `then` with it, or lets
  // the read finish when it isn't there yet (the next key finds it).
  buffer(f, cx) {
    const have = this.buffers.get(f.path);
    if (have || this.loadingBuf.has(f.path) || this.unreadable.has(f.path)) return have ?? null;
    this.loadingBuf.add(f.path);
    cx.spawn(async (cx) => {
      try {
        const abs = `${this.root}/${f.path}`;
        const [text, size] = await Promise.all([
          readTextFile(abs),
          exec("wc", ["-c", "--", f.path], { cwd: this.root }).then((r) => Number(r.stdout.trim().split(/\s+/)[0])).catch(() => Infinity),
        ]);
        // Over what a read returns whole (1 MiB), or not clean text: not edited here.
        if (text == null || !(size < 1000000) || text.includes("\0") || text.includes("�")) this.unreadable.add(f.path);
        else if (!this.buffers.has(f.path)) this.buffers.set(f.path, { buf: ed.fromText(text), disk: text, undo: [], redo: [], dirty: false, writing: false, tick: 0 });
      } catch {
        this.unreadable.add(f.path);
      }
      this.loadingBuf.delete(f.path);
      cx.notify();
    });
    return null;
  }

  // Reads the cursor's file ahead of an edit, when it could be edited.
  warm(f, cx) {
    if (this.head === null && !this.on && f.parsed && !f.binary && f.status !== "D") this.buffer(f, cx);
  }

  // The state before a change, for u.
  snapshot(e) {
    e.undo.push({ lines: e.buf.lines, line: this.lineNo(), want: this.cursor.want });
    if (e.undo.length > 200) e.undo.shift();
    e.redo = [];
  }

  // The cursor on a line of the new side (it may not be in the diff until
  // the file's diff is run again: `hold` keeps its key until then).
  cursorAt(path, line, want) {
    this.cursor = { ...this.cursor, path, key: `n:${line}`, want, side: "new", hold: true };
  }

  // What an edit does to the screen: the lines of one row typed over in
  // place, or (a change in the number of lines) nothing until the diff.
  live(f, line, lines) {
    for (const h of f.parsed?.hunks ?? []) for (const r of h.rows) if (r.n === line) r.text = lines[line - 1];
    if (f.newLines) f.newLines[line - 1] = expandTabs(lines[line - 1]);
    f.v = (this.ver = (this.ver ?? 0) + 1);
  }

  // Puts a result of edit.js in the buffer. `typing`: only one line's
  // characters changed (shown now, written after a pause); else written at once.
  apply(f, e, res, typing, cx, now = false) {
    e.buf = { ...e.buf, lines: res.lines };
    e.dirty = true;
    if (typing) {
      this.live(f, res.line + 1, res.lines);
      this.changed(cx);
      if (now) { this.flushEdit(f.path, cx); return; }
      const tick = ++e.tick;
      cx.spawn(async (cx) => {
        await cx.sleep(400);
        if (e.tick === tick) this.flushEdit(f.path, cx);
      });
    } else this.flushEdit(f.path, cx);
  }

  // Writes the buffer, then runs the file's diff again; again while keys keep changing it.
  flushEdit(path, cx) {
    const e = this.buffers.get(path);
    if (!e || e.writing) return;
    e.tick++;
    e.writing = true;
    cx.spawn(async (cx) => {
      try {
        for (;;) {
          const text = ed.toText(e.buf);
          if (text !== e.disk) {
            await writeTextFile(`${this.root}/${path}`, text, e.disk);
            e.disk = text;
            e.wrote = Date.now();
          }
          const f = this.files.find((x) => x.path === path);
          if (!f) break;
          const patch = await this.git.patch(this.cmp, f).catch(() => null);
          // An untracked file's blob id is how a reload knows it's the same file.
          const blob = f.untracked ? (await this.git.git(["hash-object", "--", path]).catch(() => "")).trim() || null : f.blob;
          if (ed.toText(e.buf) !== e.disk) continue;
          if (patch != null) { this.rediff(f, e, patch, blob); this.changed(cx); }
          break;
        }
        e.dirty = false;
      } catch (err) {
        // The file changed under the pane (or can't be written): drop what's held.
        this.buffers.delete(path);
        if (this.ins?.path === path) { this.mode = "normal"; this.ins = null; }
        notify({ title: "Review", body: `Couldn't save ${path}: ${message(err)}`, level: "error" });
        this.reload(cx);
      }
      e.writing = false;
      cx.notify();
    });
  }

  // The file's new diff in place of the old, its colors kept until the text is read again.
  rediff(f, e, patch, blob) {
    const next = this.prepare({ ...f, patch, add: null, blob }, null);
    next.del = next.parsed.hunks.reduce((n, h) => n + h.rows.filter((r) => r.k === "del").length, 0);
    next.hl = f.hl && { old: f.hl.old, new: f.hl.new && ed.realign(f.hl.new, e.buf.lines, expandTabs) };
    next.newLines = e.buf.lines.map(expandTabs);
    next.textState = null;
    const i = this.files.findIndex((x) => x.path === f.path);
    if (i < 0) return;
    if (f.parsed && f.parsed.hunks.length !== next.parsed.hunks.length) this.expanded.delete(f.path);
    this.files[i] = next;
    if (this.cursor?.hold) this.cursor.hold = false;
  }

  // i a I A o O x D C p P u ctrl-r and dd cc yy: Normal mode's edits.
  editKey(c, at, f, cx) {
    if (c === "yy") {
      const raw = this.rawOf(f, at.stop);
      this.yank({ linewise: true, lines: [raw] }, cx);
      return;
    }
    const why = this.noEdit(f);
    if (why) { this.denied(why); return; }
    const e = this.buffer(f, cx);
    if (!e) return;
    const lines = e.buf.lines;
    const line = this.lineNo() - 1;
    const raw = lines[line] ?? "";
    const i = Math.min(this.idxOf(raw), Math.max(0, raw.length - 1));
    let res;
    switch (c) {
      case "i": case "a": case "I": case "A": {
        this.snapshot(e);
        const idx = c === "i" ? i : c === "a" ? Math.min(i + 1, raw.length) : c === "I" ? ed.firstNonBlank(raw) : raw.length;
        this.enterInsert(f, e, line, idx);
        return;
      }
      case "o": case "O":
        this.snapshot(e);
        res = ed.openLine(lines, line, c === "o");
        this.apply(f, e, res, false, cx);
        this.enterInsert(f, e, res.line, res.idx);
        return;
      case "x": case "D": {
        if (!raw) return;
        this.snapshot(e);
        res = ed.deleteChars(lines, { line, idx: i }, { line, idx: c === "x" ? i : raw.length - 1 });
        this.yank({ linewise: false, text: res.removed }, cx, false);
        break;
      }
      case "dd": {
        this.snapshot(e);
        res = ed.deleteLines(lines, line, line);
        this.yank({ linewise: true, lines: res.removed }, cx);
        break;
      }
      case "cc": {
        this.snapshot(e);
        const indent = ed.leadingWs(raw);
        this.yank({ linewise: true, lines: [raw] }, cx, false);
        res = { lines: lines.map((l, k) => (k === line ? indent : l)), line, idx: indent.length };
        this.apply(f, e, res, true, cx);
        this.enterInsert(f, e, line, indent.length);
        return;
      }
      case "C": {
        this.snapshot(e);
        if (raw) {
          res = ed.deleteChars(lines, { line, idx: i }, { line, idx: raw.length - 1 });
          this.yank({ linewise: false, text: res.removed }, cx, false);
          this.apply(f, e, res, true, cx);
        }
        this.enterInsert(f, e, line, i);
        return;
      }
      case "p": case "P": {
        const r = this.register;
        if (!r) return;
        this.snapshot(e);
        res = r.linewise ? ed.putLines(lines, line, r.lines, c === "P") : ed.putChars(lines, line, i, r.text, c === "P");
        break;
      }
      case "u": case "ctrl-r": {
        const from = c === "u" ? e.undo : e.redo, to = c === "u" ? e.redo : e.undo;
        const s = from.pop();
        if (!s) return;
        to.push({ lines: e.buf.lines, line: this.lineNo(), want: this.cursor.want });
        e.buf = { ...e.buf, lines: s.lines };
        e.dirty = true;
        if (s.line != null) this.cursorAt(f.path, Math.min(s.line, s.lines.length), s.want);
        this.flushEdit(f.path, cx);
        return;
      }
    }
    if (!res) return;
    this.apply(f, e, res, c === "x" || c === "D", cx, true);
    this.cursorAt(f.path, res.line + 1, ed.displayCol(res.lines[res.line] ?? "", res.idx));
  }

  yank(reg, cx, clip = true) {
    this.register = reg;
    if (clip) cx.write_to_clipboard(reg.linewise ? reg.lines.join("\n") + "\n" : reg.text);
  }

  // ---- Insert ---------------------------------------------------------------

  enterInsert(f, e, line, idx) {
    this.mode = "insert";
    this.pending = null;
    this.ins = { path: f.path, line: line + 1, idx };
    this.syncInsert(e);
  }

  // The cursor follows Insert's place.
  syncInsert(e) {
    const { path, line, idx } = this.ins;
    this.cursorAt(path, line, ed.displayCol(e.buf.lines[line - 1] ?? "", idx));
  }

  // Esc: written now, the caret one back as in vim.
  exitInsert(cx) {
    const ins = this.ins, e = ins && this.buffers.get(ins.path);
    this.mode = "normal";
    this.ins = null;
    if (e) {
      // Nothing typed: nothing to undo.
      if (e.undo.at(-1)?.lines === e.buf.lines) e.undo.pop();
      const raw = e.buf.lines[ins.line - 1] ?? "";
      this.cursorAt(ins.path, ins.line, ed.displayCol(raw, Math.max(0, Math.min(ins.idx, raw.length) - 1)));
      this.flushEdit(ins.path, cx);
    }
    cx.notify();
  }

  // Whatever mode, back to Normal (a comment is opening).
  leaveModes(cx) {
    if (this.mode === "insert") this.exitInsert(cx);
    this.mode = "normal";
    this.pending = this.anchor = this.sel = null;
  }

  insertKey(e, cx) {
    const k = e.keystroke;
    const ch = this.typed(e);
    if (k === "escape") { this.exitInsert(cx); return true; }
    const { path, line, idx } = this.ins ?? {};
    const f = this.files.find((x) => x.path === path), en = this.buffers.get(path);
    if (!f || !en) { this.exitInsert(cx); return true; }
    const lines = en.buf.lines;
    let res, typing = true;
    if (k === "enter" || k === "shift-enter") { res = ed.newline(lines, line - 1, idx); typing = false; }
    else if (k === "backspace") {
      res = ed.backspace(lines, line - 1, idx);
      if (!res) return true;
      typing = res.line === line - 1;
    } else if (k === "tab") res = ed.typeText(lines, line - 1, idx, ed.indentUnit(lines));
    else if (k === "left" || k === "right") {
      const to = Math.max(0, Math.min(lines[line - 1].length, idx + (k === "right" ? 1 : -1)));
      this.ins.idx = to;
      this.syncInsert(en);
      cx.notify();
      return true;
    } else if (ch) res = ed.typeText(lines, line - 1, idx, ch);
    else return false;
    this.apply(f, en, res, typing, cx);
    this.ins = { path, line: res.line + 1, idx: res.idx };
    this.syncInsert(en);
    this.showCursor();
    cx.notify();
    return true;
  }

  // ---- Visual ---------------------------------------------------------------

  // The selection from the anchor to the cursor: the stops between (in the
  // walk of this side) and, per stop, the display columns it covers.
  updateSel() {
    this.sel = null;
    if (this.mode !== "visual" && this.mode !== "vline") return;
    const at = this.here(), a = this.anchor;
    const file = at && this.nav[at.fileIdx];
    const list = file && file.path === a.path ? walk(file, this.cursor.side, this.split()) : null;
    const ia = list ? list.findIndex((s) => s.key === a.key) : -1, ib = list ? list.indexOf(at.stop) : -1;
    if (ia < 0 || ib < 0 || !at.stop.row) { this.mode = "normal"; this.anchor = null; return; }
    const f = this.files[file.fi];
    const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
    const stops = list.slice(lo, hi + 1).filter((s) => s.row);
    const ends = ia <= ib ? [a.want, this.cursor.want] : [this.cursor.want, a.want];
    const cols = new Map();
    stops.forEach((s, k) => {
      const raw = s.row.text, text = expandTabs(raw);
      let from = 0, to = text.length + 1;
      if (this.mode === "visual") {
        const first = k === 0, last = k === stops.length - 1;
        const w = (col) => Math.min(ed.rawIndex(raw, col), Math.max(0, raw.length - 1));
        const end = (col) => ed.displayCol(raw, Math.min(w(col) + 1, raw.length));
        if (first) from = ed.displayCol(raw, w(ends[0]));
        if (last) to = Math.max(end(ends[1]), from + 1);
        if (first && last) { const [x, y] = ends[0] <= ends[1] ? ends : [ends[1], ends[0]]; from = ed.displayCol(raw, w(x)); to = Math.max(end(y), from + 1); }
      }
      cols.set(s.key, [from, to]);
    });
    this.sel = { path: file.path, cols, stops, ends, f };
  }

  // The selection as a range of the file's buffer, new-side lines only:
  // {from: {line, idx}, to: {line, idx}} (0-based), or null if it has none.
  selRange() {
    const sel = this.sel, e = sel && this.buffers.get(sel.path);
    if (!sel || !e) return null;
    const lines = sel.stops.filter((s) => s.key[0] === "n");
    if (!lines.length) return null;
    const first = lines[0], last = lines.at(-1);
    const nA = Number(first.key.slice(2)) - 1, nB = Number(last.key.slice(2)) - 1;
    const want = (s, w) => Math.min(ed.rawIndex(e.buf.lines[Number(s.key.slice(2)) - 1] ?? "", w), Math.max(0, (e.buf.lines[Number(s.key.slice(2)) - 1] ?? "").length - 1));
    const isFirst = first === sel.stops[0], isLast = last === sel.stops.at(-1);
    const same = first === last;
    let a = isFirst ? want(first, sel.ends[0]) : 0, b = isLast ? want(last, sel.ends[1]) : Math.max(0, (e.buf.lines[nB] ?? "").length - 1);
    if (same && isFirst && isLast) [a, b] = [Math.min(want(first, sel.ends[0]), want(first, sel.ends[1])), Math.max(want(first, sel.ends[0]), want(first, sel.ends[1]))];
    return { from: { line: nA, idx: a }, to: { line: nB, idx: b }, e };
  }

  visualKey(k, ch, at, f, cx) {
    const c = ch ?? k;
    switch (c) {
      case "escape": break;
      case "v": case "V": {
        const mode = c === "v" ? "visual" : "vline";
        this.mode = this.mode === mode ? "normal" : mode;
        if (this.mode === "normal") { this.anchor = null; this.sel = null; }
        return true;
      }
      case "w": case "b": case "e": case "0": case "^": case "$": this.motion(c, at, f, cx); return true;
      case "G": this.edgeLine(true, cx); return true;
      case "g": this.pending = "g"; return true;
      case "ctrl-c": {
        const side = this.cursor.side, field = side === "old" ? "o" : "n";
        const nums = (this.sel?.stops ?? []).map((s) => s.row[field]).filter((n) => n != null);
        const [start, end] = nums.length ? [Math.min(...nums), Math.max(...nums)] : [null, null];
        this.leaveModes(cx);
        if (start == null) return true;
        this.lineClick(f, side, start, false, cx);
        this.composer.end = end;
        this.changed(cx);
        return true;
      }
      case "y": {
        const stops = this.sel?.stops ?? [];
        const lines = stops.map((s) => s.row.text);
        if (this.mode === "vline") this.yank({ linewise: true, lines }, cx);
        else {
          const cols = stops.map((s) => this.sel.cols.get(s.key));
          this.yank({ linewise: false, text: lines.map((l, i) => l.slice(ed.rawIndex(l, cols[i][0]), ed.rawIndex(l, cols[i][1]))).join("\n") }, cx);
        }
        this.leaveVisual(cx);
        return true;
      }
      case "d": case "x": case "c": return this.visualChange(c, f, cx);
      default: return false;
    }
    this.leaveVisual(cx);
    return true;
  }

  leaveVisual(cx) {
    this.mode = "normal";
    this.anchor = this.sel = null;
    cx.notify();
  }

  // d x c on the selection: lines or characters of the new side.
  visualChange(c, f, cx) {
    const why = this.noEdit(f);
    if (why) { this.denied(why); return true; }
    const e = this.buffer(f, cx);
    const r = e && this.selRange();
    if (!r) return true;
    const linewise = this.mode === "vline";
    this.snapshot(e);
    let res;
    if (linewise) {
      const lines = e.buf.lines;
      res = c === "c"
        ? { lines: [...lines.slice(0, r.from.line), "", ...lines.slice(r.to.line + 1)], line: r.from.line, idx: 0, removed: lines.slice(r.from.line, r.to.line + 1) }
        : ed.deleteLines(lines, r.from.line, r.to.line);
      this.yank({ linewise: true, lines: res.removed }, cx);
    } else {
      res = ed.deleteChars(e.buf.lines, r.from, r.to);
      this.yank({ linewise: false, text: res.removed }, cx);
    }
    this.mode = "normal";
    this.anchor = this.sel = null;
    this.apply(f, e, res, false, cx);
    this.cursorAt(f.path, res.line + 1, ed.displayCol(res.lines[res.line] ?? "", res.idx));
    if (c === "c") this.enterInsert(f, e, res.line, linewise ? 0 : Math.min(r.from.idx, res.lines[res.line].length));
    return true;
  }

  // Half a page down (1) or up (-1), the cursor keeping its place on screen
  // (brought on screen first if it was off it).
  halfPage(at, dir, cx) {
    const s = this.scroll;
    const height = s.height || s.viewportHeight || 800;
    const from = s.gliding ?? s.top;
    const half = Math.floor(height / 2);
    const top = Math.max(0, Math.min(s.total() - height, from + dir * half));
    const y = s.offsets[at.stop.i];
    const target = top === from ? y + dir * half : top + Math.max(HEADER, Math.min(height - 2 * ROW, y - from));
    const to = nearestAt(this.nav, this.cursor.side, this.split(), s.offsets, target);
    if (to) this.place(to);
    s.glide(top, cx);
  }

  // The cursor on a file's first change, its header at the top (or the
  // cursor near the bottom, when the change is further down than that).
  jumpFile(fileIdx, cx) {
    const file = this.nav[fileIdx];
    if (!file) return;
    this.place({ fileIdx, stop: firstChange(file) });
    const s = this.scroll;
    const height = s.height || s.viewportHeight || 800;
    const top = s.offsets[file.head];
    const bottom = s.offsets[this.cursor.i + 1] + 3 * ROW;
    s.glide(bottom - top > height ? bottom - height : top, cx);
  }

  // ---- file tree ------------------------------------------------------------

  treeShown() {
    return shared("review.tree") ?? true;
  }

  toggleTree(cx) {
    setShared("review.tree", !this.treeShown());
    cx.notify();
  }

  // A file picked in the tree: its header at the top and the cursor on its
  // first change, the page showing more files first when it's past them.
  goToFile(path, cx) {
    const k = this.files.findIndex((f) => f.path === path);
    if (k < 0) return;
    if (k >= this.limit) {
      this.limit = Math.ceil((k + 1) / PAGE) * PAGE;
      this.build();
      this.totals();
    }
    this.leaveModes(cx);
    this.jumpFile(this.nav.findIndex((x) => x.path === path), cx);
    this.handle.focus();
    cx.notify();
  }

  unfold(at, f, cx) {
    const { stop } = at;
    if (stop.fold != null) this.expand(f, stop.fold, cx);
    else if (stop.key === "large") { this.forced.add(f.path); this.fetchFile(f, cx); this.changed(cx); }
    else if (stop.key === "head" && !this.isOpen(f, this.viewedMap())) this.toggle(f, cx);
  }

  commentAt(at, f, cx) {
    const { stop } = at;
    if (stop.row) this.lineClick(f, stop.key[0] === "o" ? "old" : "new", Number(stop.key.slice(2)), false, cx);
    else if (stop.key === "head") this.fileComment(f, cx);
    else return;
    const card = this.items.findIndex((it) => it.kind === "composer");
    if (card >= 0) this.scroll.reveal(card, { margin: ROW, marginTop: HEADER });
  }

  // The file in nvim, in a new tab, at the cursor (a deleted line: the
  // nearest line the new version has).
  openInEditor(at, f) {
    if (f.status === "D") { notify({ title: "Review", body: `${f.path} is deleted in this version.`, level: "error" }); return; }
    const { stop } = at;
    const onNew = stop.key.startsWith("n:");
    const near = onNew ? stop : this.nav[at.fileIdx].list.filter((s) => s.row?.n != null)
      .reduce((b, s) => (!b || Math.abs(s.i - stop.i) < Math.abs(b.i - stop.i) ? s : b), null);
    const line = near?.row.n ?? 1;
    const col = onNew ? byteCol(stop.row.text, clampCol(expandTabs(stop.row.text), this.cursor.want), TAB) : 0;
    run("tab.new", { name: f.path.split("/").pop(), folder: this.root, ...(this.space ? { space: this.space } : {}), argv: ["nvim", `+call cursor(${line}, ${col + 1})`, "--", f.path] });
  }

  // Viewed folds the file and moves on to the next one.
  toggleViewed(at, f, cx) {
    if (!f.fp) return;
    const viewed = this.isViewed(f);
    this.setViewed(f, !viewed, cx);
    if (viewed) return;
    const next = this.nav.findIndex((x) => x.path === f.path) + 1;
    if (next > 0 && this.nav[next]) this.jumpFile(next, cx);
  }

  // ctrl-h / ctrl-l (keys.json routes them here over pane-nav): the other
  // half of a split diff, else the pane on that side.
  sideKey(side, cx) {
    if (this.mode === "insert") return;
    const tab = panes().find((p) => p.pane === focused()?.pane)?.tab;
    if (!this.handle.is_focused() && !(this.tab && tab === this.tab)) return;
    const at = !this.composer && !this.menu && this.split() ? this.here() : null;
    if (at && this.cursor.side !== side) {
      if (!at.stop.side) { this.cursor.side = side; cx.notify(); return; }
      const to = otherSide(this.nav[at.fileIdx], at.stop, side);
      if (to) { this.place({ fileIdx: at.fileIdx, stop: to }); this.showCursor(); cx.notify(); return; }
    }
    run("pane.go", { direction: side === "old" ? "left" : "right" });
  }

  // ---- search -------------------------------------------------------------

  openSearch(cx) {
    this.keysOpen = false;
    this.findField.set_value("");
    this.opening = Date.now();
    this.findField.focus();
    cx.notify();
  }

  // Enter: highlight the pattern (an empty one: the last again) and go to
  // the next match from the cursor.
  commitSearch(cx) {
    const pattern = this.findField.value() || this.lastPattern;
    const re = compile(pattern);
    if (!re) { this.clearSearch(cx); return; }
    this.search = { pattern, re };
    this.lastPattern = pattern;
    this.findField.set_value(pattern);
    this.findField.blur();
    this.handle.focus();
    this.changed(cx);
    this.searchJump(1);
  }

  clearSearch(cx) {
    this.search = null;
    this.wrapped = false;
    this.findField.set_value("");
    this.findField.blur();
    this.takeKeys();
    this.changed(cx);
  }

  findMatches(items) {
    this.matches = this.search ? matchItems(items, this.search.re, (r) => expandTabs(r.text)) : [];
    this.matchAt = new Map();
    for (const m of this.matches) {
      const key = `${m.i}:${m.side}`;
      if (!this.matchAt.has(key)) this.matchAt.set(key, []);
      this.matchAt.get(key).push(m);
    }
  }

  // Where the cursor is, as a place among the matches.
  cursorSpot(at = this.here()) {
    if (!at) return { i: -1, side: null, col: -1 };
    const { stop } = at;
    return { i: stop.i, side: stop.side, col: stop.row ? clampCol(expandTabs(stop.row.text), this.cursor.want) : -1 };
  }

  // The next (1) or previous (-1) match from the cursor, wrapping.
  searchJump(dir) {
    if (!this.search) return;
    const hit = nextMatch(this.matches, this.cursorSpot(), dir);
    if (!hit) return;
    const { match: m } = hit;
    const fileIdx = this.nav.findIndex((f) => f.list.some((s) => s.i === m.i && s.side === m.side));
    if (fileIdx < 0) return;
    this.place({ fileIdx, stop: this.nav[fileIdx].list.find((s) => s.i === m.i && s.side === m.side) }, m.col);
    this.wrapped = hit.wrapped;
    this.showCursor();
  }

  // The match under the cursor's index, or -1.
  currentMatch() {
    const at = this.here();
    if (!at?.stop.row) return -1;
    const { i, side, col } = this.cursorSpot(at);
    return this.matches.findIndex((m) => m.i === i && m.side === side && col >= m.col && col < m.col + m.len);
  }

  searchBox(t) {
    const total = this.matches.length;
    const k = this.search && total ? this.currentMatch() : -1;
    const count = this.searching || !this.search ? null
      : !total ? "No match"
      : `${this.wrapped ? "W " : ""}${k >= 0 ? k + 1 : "?"}/${total}`;
    return h_flex().id("rv-search").h(28).w(this.narrow ? 150 : 220).flex_shrink(1).min_w(100).px(8).gap(6).items_center().rounded(6)
      .border_1().border_color(this.searching ? t.accent : t.border).bg(t.surface)
      .on_mouse_down("left", stop)
      .child(div().flex_none().text_size(12.5).font_family(this.mono).text_color(t.dim).child("/"))
      .child(Input.new(this.findField).flex_1().min_w(0).text_size(12.5).font_family(this.mono))
      .when(Boolean(count), (el) => el.child(div().flex_none().text_size(11.5).font_family(this.mono)
        .text_color(total ? t.muted : t.blocked).child(count)));
  }

  // ---- items --------------------------------------------------------------

  // The page as rows of known height: per file a header, then (when open)
  // its comments, hunks, lines, comment cards and the composer, then its
  // bottom edge.
  build() {
    const W = this.scroll.width || 1000;
    const split = this.split();
    const viewed = this.viewedMap();
    const byPath = new Map();
    for (const c of this.comments()) byPath.set(c.path, [...(byPath.get(c.path) ?? []), c]);
    const items = [];
    const shown = this.files.slice(0, this.limit);
    // Gutters fit the longest line number; code wraps at what's left.
    const maxLine = shown.reduce((m, f) => Math.max(m, f.maxLine ?? 1, f.newLines?.length ?? 0), 1);
    this.numW = Math.max(36, String(maxLine).length * this.cell + 18);
    const inner = W - 2 * PAD - 2;
    const fit = (codeW) => Math.max(12, Math.floor((codeW - 8) / this.cell) - 1);
    this.colsUnified = fit(inner - 2 * this.numW - MARK);
    this.cols = split ? fit((inner - 1) / 2 - this.numW - MARK) : this.colsUnified;
    const cache = this.fileItems ?? new Map();
    const fresh = new Map();
    const view = `${split}|${W}|${this.cell}|${this.cols}|${this.colsUnified}|${JSON.stringify([...this.forced])}`;
    shown.forEach((f, fi) => {
      const open = this.isOpen(f, viewed);
      const mine = byPath.get(f.path) ?? [];
      const comp = this.composer?.path === f.path ? JSON.stringify({ ...this.composer, placed: undefined }) : "";
      const key = `${f.v}|${fi}|${open}|${view}|${mine.length ? JSON.stringify(mine) : ""}|${comp}|${JSON.stringify(this.expanded.get(f.path) ?? null)}`;
      const hit = cache.get(f.path);
      if (hit && hit.key === key) {
        fresh.set(f.path, hit);
        items.push(...hit.items);
        return;
      }
      const at = items.length;
      this.fileBody(f, fi, open, mine, this.splitFor(f), W, items);
      fresh.set(f.path, { key, items: items.slice(at) });
    });
    this.fileItems = fresh;
    if (this.files.length > this.limit) items.push({ kind: "more", rest: this.files.length - this.limit, h: 56 });
    items.forEach((it, i) => { it.i = i; });
    this.items = items;
    this.headers = new Map(items.filter((it) => it.kind === "header").map((it) => [it.fi, it]));
    this.scroll.measure(items.map((it) => it.h));
    this.findMatches(items);
    this.nav = stops(items);
    this.settleCursor();
  }

  // One file's items: header, then (when open) comments, hunks and rows.
  fileBody(f, fi, open, mine, split, W, items) {
    {
      items.push({ kind: "header", f, fi, open, h: HEADER });
      if (!open) { items.push({ kind: "gap", fi, h: GAP }); return; }
      const placed = new Set(this.composer?.edit ? [this.composer.edit] : []);
      const body = [];
      for (const c of mine.filter((c) => c.side == null)) {
        if (!placed.has(c.id)) body.push(this.noteItem(c, f, fi, W, false));
        placed.add(c.id);
      }
      if (this.composer?.path === f.path && this.composer.side == null) body.push({ kind: "composer", f, fi, h: COMPOSER });
      const top = body.length;
      let rowsShown = false;
      if (!f.parsed && f.untracked && f.stat && f.binary) body.push({ kind: "info", fi, text: "Binary file not shown.", h: ROW + 16 });
      else if (!f.parsed && f.untracked && f.stat && f.add > LARGE && !this.forced.has(f.path)) body.push({ kind: "large", f, fi, h: 44 });
      else if (!f.parsed) body.push({ kind: "info", fi, text: f.error ?? "Loading…", h: ROW + 16 });
      else if (f.binary || f.parsed.binary) body.push({ kind: "info", fi, text: "Binary file not shown.", h: ROW + 16 });
      else if (!f.parsed.hunks.length) body.push({ kind: "info", fi, text: f.old ? "File renamed without changes." : "No content changes.", h: ROW + 16 });
      else if (f.rows > LARGE && !this.forced.has(f.path)) body.push({ kind: "large", f, fi, h: 44 });
      else {
        rowsShown = true;
        const ex = this.expanded.get(f.path) ?? {};
        const hunks = f.parsed.hunks;
        const lines = f.newLines;
        const add = (rows) => this.pushRows(body, f, fi, rows, split, mine, placed, W);
        hunks.forEach((h, hi) => {
          const gap = gapBefore(hunks, hi);
          const size = Math.max(0, gap.to - gap.from + 1);
          const shown = lines ? Math.min(ex[hi] ?? 0, size) : 0;
          if (size - shown > 0 || hi === 0) body.push({ kind: "hunk", f, fi, hi, hunk: h, hidden: size - shown, h: HUNK });
          add([...(shown ? contextRows(lines, gap.to - shown + 1, gap.to, gap.shift) : []), ...h.rows]);
        });
        if (lines) {
          const gap = gapAfter(hunks, lines.length);
          const size = Math.max(0, gap.to - gap.from + 1);
          const shown = Math.min(ex.tail ?? 0, size);
          if (shown) add(contextRows(lines, gap.from, gap.from + shown - 1, gap.shift));
          if (size - shown > 0) body.push({ kind: "tail", f, fi, hidden: size - shown, h: HUNK });
        }
      }
      // Line comments with no line here: outdated, or outside what's shown.
      const lost = mine.filter((c) => !placed.has(c.id));
      if (lost.length) body.splice(top, 0, ...lost.map((c) => this.noteItem(c, f, fi, W, rowsShown ? "Outdated" : "Not shown")));
      items.push(...body, { kind: "end", fi, h: END }, { kind: "gap", fi, h: GAP });
    }
  }

  pushRows(body, f, fi, rows, split, mine, placed, W) {
    const c = this.composer;
    // A row is as tall as its longest wrapped side.
    const wrap = (r) => (r ? wrapPoints(expandTabs(r.text), split ? this.cols : this.colsUnified) : [0]);
    const lineItems = split
      ? pairRows(rows).map((p) => {
        const wl = wrap(p.l), wr = p.r === p.l ? wl : wrap(p.r);
        return { kind: "pair", f, fi, l: p.l, r: p.r, wl, wr, h: ROW * Math.max(wl.length, wr.length) };
      })
      : rows.map((r) => {
        const w = wrap(r);
        return { kind: "line", f, fi, row: r, w, h: ROW * w.length };
      });
    for (const it of lineItems) {
      body.push(it);
      const ends = split
        ? [it.l && ["old", it.l.o], it.r && ["new", it.r.n]].filter(Boolean)
        : [it.row.n != null && ["new", it.row.n], it.row.o != null && ["old", it.row.o]].filter(Boolean);
      for (const [side, line] of ends) {
        for (const note of mine) {
          if (placed.has(note.id) || note.side !== side || note.end !== line) continue;
          placed.add(note.id);
          body.push(this.noteItem(note, f, fi, W, false));
        }
      }
      if (c && c.path === f.path && c.side != null && !c.placed && ends.some(([side, line]) => side === c.side && line === c.end)) {
        c.placed = true;
        body.push({ kind: "composer", f, fi, h: COMPOSER });
      }
    }
  }

  noteItem(c, f, fi, W, outdated) {
    const chars = Math.max(20, Math.floor((W - 2 * PAD - 2 - 24 - 24) / 7));
    const lines = c.text.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / chars)), 0);
    return { kind: "note", c, f, fi, outdated, h: 22 + 22 + lines * 19 + 20 };
  }

  // ---- drawing ------------------------------------------------------------

  // State changes never happen in render (the shell rolls a render's
  // writes back, and cuts a long one short when live data changes): this
  // tick rebuilds the rows when something changed, notices comments and
  // marks written by other copies, and starts loading the files on screen.
  tick(cx) {
    if (this.overlay) return;
    const sig = [this.readShared(), this.scroll.width, theme().background];
    if (!this.sig || sig.some((v, i) => v !== this.sig[i])) this.dirty = true;
    this.sig = sig;
    this.publish();
    this.resolveChats(cx);
    if (this.dirty) this.flush(cx);
    this.loadVisible(cx);
    const at = this.here();
    if (at) this.warm(this.files[this.nav[at.fileIdx].fi], cx);
    // Showing this pane (its tab selected, or moved to) gives it the keyboard.
    const f = focused();
    const shown = Boolean(this.tab) && f?.tab === this.tab && panes().find((p) => p.pane === f.pane)?.mod === "review";
    if (shown && !this.shown) this.takeKeys();
    this.shown = shown;
    this.hostBar(cx);
  }

  flush(cx) {
    this.dirty = false;
    this.splitView = shared("review.split") ?? true;
    if (this.composer) this.composer.placed = false;
    this.build();
    this.totals();
    cx.notify();
  }

  // The open files with rows on screen (and the next ones) load their diff
  // and colors.
  loadVisible(cx) {
    if (!this.items.length || !this.cmp) return;
    const map = this.viewedMap();
    const first = Math.max(0, this.scroll.indexAt(0));
    let end = first;
    const bottom = this.scroll.top + (this.scroll.viewportHeight || 800) + 600;
    while (end < this.items.length && this.scroll.offsets[end] < bottom) end++;
    const seen = new Set();
    for (let i = first; i < end; i++) seen.add(this.items[i].f ?? this.files[this.items[i].fi]);
    for (const f of seen) {
      if (!f || !this.isOpen(f, map)) continue;
      if (f.parsed) this.loadText(f, cx);
      else this.fetchFile(f, cx);
    }
  }

  render() {
    const t = theme();
    if (this.overlay) return div();
    const dark = isDark(t.background);
    this.palette = githubTheme(dark);
    this.dark = dark;
    this.mono = (settings().font_family ?? "JetBrains Mono").replace(/\s+Light$/, "");
    // The caret dims while the keyboard is elsewhere.
    const keys = this.handle.is_focused();
    this.caret = keys ? t.accent : alpha(t.muted, "80");
    this.caretText = keys ? t.accent_foreground : t.foreground;

    this.hosted = hostedBar();

    let body;
    if (this.error && !this.cmp) body = this.message(t, this.error, true);
    else if (!this.cmp || !this.scroll.sizes) body = this.message(t, "Loading…");
    else if (!this.files.length) body = this.message(t, this.head === null ? "No changes against the base, in commits or in the working tree." : "These two revisions have no differences.");
    else {
      const view = this.scroll.view(t, (i) => this.item(this.items[i], t));
      const diff = div().relative().flex_1().h_full().min_h(0).min_w(0).flex().flex_col().child(view).child(this.sticky(t));
      body = h_flex().flex_1().min_h(0).w_full().when(this.treeShown(), (el) => el.child(this.treePanel(t))).child(diff);
    }

    return v_flex().id("review").size_full()
      .on_size_change((size, cx) => { const w = size.width / (settings().zoom ?? 1); if (w !== this.width) { this.width = w; cx.notify(); } }).bg(t.background).text_color(t.foreground).font_family(UI).text_size(13)
      .track_focus(this.handle)
      .on_mouse_down("left", (_e, cx) => {
        if (this.keysOpen) { this.keysOpen = false; cx.notify(); }
        if (!this.composer) this.handle.focus();
      })
      .on_key_down((e, cx) => {
        // The search field takes the keys typed in it; Esc clears the search.
        if (this.searching) {
          if (e.keystroke === "escape") { this.clearSearch(cx); cx.stop_propagation(); }
          return;
        }
        // The send list, while open, takes its keys.
        if (this.menu === "send") {
          if (this.sendKey(e.keystroke, cx)) cx.stop_propagation();
          return;
        }
        // Insert types: every key is its own, whatever else it means.
        if (this.mode === "insert" && !this.composer && !this.menu) {
          if (this.insertKey(e, cx)) cx.stop_propagation();
          return;
        }
        if (e.keystroke === "escape" && this.composer) { this.cancelComposer(cx); cx.stop_propagation(); }
        else if (e.keystroke === "escape" && this.keysOpen) { this.keysOpen = false; cx.notify(); cx.stop_propagation(); }
        else if (e.key_char === "/" && !this.composer && !this.menu) { this.openSearch(cx); cx.stop_propagation(); }
        else if (e.key_char === "?" && !this.composer && !this.menu) { this.keysOpen = !this.keysOpen; cx.notify(); cx.stop_propagation(); }
        else if (e.keystroke === "cmd-r" || (e.keystroke === "r" && !this.composer)) { this.manual = true; this.reload(cx); cx.stop_propagation(); }
        else if (e.keystroke === "ctrl-s" && !this.composer && !this.menu) { this.sendNow(cx); cx.stop_propagation(); }
        else if (!this.composer && !this.menu && this.vimKey(e, cx)) cx.stop_propagation();
      })
      .child(this.hosted ? this.refBar(t) : this.topBar(t))
      .when(Boolean(this.error && this.cmp), (el) => el.child(div().px(PAD).py(6).text_size(12).text_color(t.blocked).bg(alpha(t.blocked, "14")).child(this.error)))
      .child(div().relative().flex_1().min_h(0).w_full().flex().flex_col().child(body)
        .child(this.cellProbe())
        .when(this.keysOpen, (el) => el.child(div().absolute().top(4).right(PAD).child(this.keysList(t)))));
  }

  // The code font's real cell width: a hidden run of PROBE characters, measured
  // as laid out (fonts differ: Fira Code's cell is wider than JetBrains Mono's).
  cellProbe() {
    return div().id("rv-cell-probe").absolute().top(-100).left(0).flex_none().whitespace_nowrap()
      .font_family(this.mono).text_size(CODE).text_color("#00000000").child("0".repeat(PROBE))
      .on_size_change((size, cx) => {
        const cell = size.width / (settings().zoom ?? 1) / PROBE;
        if (!(cell > 0) || Math.abs(cell - this.cell) < 0.001) return;
        this.cell = cell;
        this.dirty = true;
        cx.notify();
      });
  }

  // GitHub's file tree beside the diff: a click on a file goes to it, a
  // click on a folder folds it; the cursor's file is marked and kept in view.
  treePanel(t) {
    const key = this.files.map((f) => f.path).join("\0");
    if (key !== this.treeKey) { this.treeKey = key; this.tree = fileTree(this.files); }
    const live = new Map(this.files.map((f) => [f.path, f]));
    const viewed = this.viewedMap();
    const at = this.here();
    const cur = at ? this.nav[at.fileIdx]?.path ?? null : null;
    const rows = treeRows(this.tree, this.treeFolded);
    if (cur !== this.treeCur) {
      this.treeCur = cur;
      const k = rows.findIndex((r) => r.path === cur);
      if (k >= 0) this.treeScroll.scroll_to_item(k);
    }
    const marks = { A: ["diff-added", t.ansi2], D: ["diff-removed", t.ansi1], R: ["diff-renamed", t.muted] };
    const row = (r) => {
      const base = h_flex().id(`rv-t-${r.path}`).h(TREE_ROW).flex_none().mx(8).pr(8).gap(6).items_center().rounded(6).cursor_pointer();
      if (r.kind === "dir") {
        return base.pl(8 + r.depth * 16).text_color(t.muted).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (!this.treeFolded.delete(r.path)) this.treeFolded.add(r.path);
            cx.notify();
          })
          .child(svg(`${ICON}/${r.open ? "chevron-down" : "chevron-right"}.svg`).size(12).flex_none())
          .child(svg(`${ICON}/${r.open ? "folder-open" : "folder"}.svg`).size(14).flex_none())
          .child(div().min_w(0).truncate().text_color(t.foreground).child(r.name));
      }
      const f = live.get(r.path);
      const on = r.path === cur;
      const [icon, color] = marks[f?.status] ?? ["diff-modified", t.ansi3];
      return base.relative().pl(26 + r.depth * 16).text_color(t.muted)
        .when(on, (el) => el.bg(t.selected).child(div().absolute().left(0).top(6).w(3).h(TREE_ROW - 12).rounded(2).bg(t.accent)))
        .hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); this.goToFile(r.path, cx); })
        .child(svg(`${ICON}/file.svg`).size(14).flex_none())
        .child(div().min_w(0).truncate().text_color(f && this.isViewed(f, viewed) ? t.muted : t.foreground).child(r.name))
        .child(div().flex_1())
        .child(svg(`${ICON}/${icon}.svg`).size(14).flex_none().text_color(color));
    };
    return v_flex().id("rv-tree").w(TREE).flex_none().h_full().py(8).border_r(1).border_color(t.border)
      .overflow_y_scrollbar().track_scroll(this.treeScroll).children(rows.map(row));
  }

  message(t, text, error = false) {
    return v_flex().flex_1().items_center().justify_center().gap(8).p(24)
      .child(svg(`${ICON}/review.svg`).size(28).text_color(t.dim))
      .child(div().max_w(520).text_size(13).text_color(error ? t.blocked : t.muted).child(text));
  }

  // The header of the file at the top of the viewport, held there while
  // its rows scroll under it.
  sticky(t) {
    const i = this.scroll.indexAt(0);
    const it = this.items[i];
    if (!it || it.kind === "header" || it.kind === "gap" || it.kind === "end") return div();
    const head = this.headers.get(it.fi);
    if (!head) return div();
    return div().absolute().top(0).left(0).right(8).h(HEADER).bg(t.background).child(this.header(head, t, true));
  }

  item(it, t) {
    if (!it) return div();
    switch (it.kind) {
      case "header": return this.header(it, t, false);
      case "gap": return div().w_full().h(it.h).flex_none();
      case "more": return div().w_full().h(it.h).flex_none().px(PAD).flex().items_center().justify_center().gap(10)
        .child(div().text_size(12.5).text_color(t.muted).child(`${plural(it.rest, "more file")} not shown.`))
        .child(this.button(t, "rv-more", `Show ${Math.min(PAGE, it.rest)} more`, (cx) => { this.limit += PAGE; this.changed(cx); }));
      case "end": return this.wrap(it, div().size_full().border_l(1).border_r(1).border_b(1).border_color(t.border).rounded_b(6));
      case "line": return this.wrap(it, this.unifiedRow(it, t));
      case "pair": return this.wrap(it, this.splitRow(it, t));
      case "hunk": return this.wrap(it, this.hunkRow(it, t));
      case "tail": return this.wrap(it, this.tailRow(it, t));
      case "note": return this.wrap(it, this.note(it, t));
      case "composer": return this.wrap(it, this.composerCard(it, t));
      case "large": return this.wrap(it, this.sides(t, h_flex().size_full().px(16).gap(10).items_center().when(this.selected(it), (el) => el.border_1().border_color(this.caret))
        .child(div().text_color(t.muted).child(`Large diff: ${it.f.rows ?? it.f.add} lines.`))
        .child(this.button(t, `rv-load-${it.i}`, "Load diff", (cx) => { this.forced.add(it.f.path); this.fetchFile(it.f, cx); this.changed(cx); }))));
      default: return this.wrap(it, this.sides(t, div().size_full().px(16).flex().items_center().text_color(t.dim).child(it.text ?? "")));
    }
  }

  wrap(it, inner) {
    return div().w_full().h(it.h).flex_none().px(PAD).child(inner);
  }

  sides(t, el) {
    return el.border_l(1).border_r(1).border_color(t.border);
  }

  iconButton(t, id, icon, tip, action, { size = 26, on = false, disabled = false } = {}) {
    return div().id(id).size(size).flex_none().flex().items_center().justify_center().rounded(6)
      .text_color(disabled ? t.dim : on ? t.foreground : t.muted)
      .when(on, (el) => el.bg(t.selected))
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
      .on_mouse_down("left", stop)
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(svg(`${ICON}/${icon}.svg`).size(Math.round(size * 0.55)));
  }

  button(t, id, label, action, { primary = false, disabled = false, icon = null } = {}) {
    const green = this.dark ? "#238636" : "#1f883d";
    return h_flex().id(id).h(28).px(12).gap(6).flex_none().items_center().rounded(6).text_size(12.5).font_medium()
      .border_1().border_color(primary ? alpha("#ffffff", "1a") : t.border)
      .bg(primary ? (disabled ? alpha(green, "80") : green) : t.surface)
      .text_color(primary ? "#ffffff" : disabled ? t.dim : t.foreground)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(primary ? alpha(green, "e6") : t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
      .on_mouse_down("left", stop)
      .when(Boolean(icon), (el) => el.child(svg(`${ICON}/${icon}.svg`).size(14)))
      .child(label);
  }

  // ---- top bar ------------------------------------------------------------

  // Totals over every file, kept between renders (a render only pays for
  // what's on screen).
  totals() {
    const map = this.viewedMap();
    let add = 0, del = 0, viewed = 0, anyOpen = false;
    for (const f of this.files) {
      add += f.add ?? 0;
      del += f.del ?? 0;
      if (this.isViewed(f, map)) viewed++;
      if (!anyOpen && this.isOpen(f, map)) anyOpen = true;
    }
    this.sums = { add, del, viewed, anyOpen };
  }

  topBar(t) {
    const files = this.files;
    const { add, del, viewed, anyOpen } = this.sums ?? { add: 0, del: 0, viewed: 0, anyOpen: true };
    const split = this.split();
    // Narrower panes drop the totals, then the labels.
    const w = this.width ?? 1200;
    const wide = w >= 1500, narrow = w < 1100;
    this.narrow = narrow;
    return h_flex().h(40).flex_none().px(narrow ? 10 : PAD).gap(narrow ? 4 : 8).items_center().border_b(1).border_color(t.border).bg(t.chrome).overflow_hidden()
      .when(files.length > 0, (el) => el.child(this.treeButton(t)))
      .child(this.refPicker(t, "base"))
      .child(this.iconButton(t, "rv-swap", "swap", this.head === null ? "Pick a branch or commit to compare to swap" : "Swap base and compare", (cx) => this.swap(cx), { disabled: this.head === null }))
      .child(this.refPicker(t, "head"))
      .when(Boolean(this.cmp) && wide, (el) => el.child(h_flex().pl(6).gap(6).items_center().text_size(12.5).flex_none()
        .child(div().text_color(t.muted).child(plural(files.length, "file")))
        .child(div().text_color(t.ansi2).child(`+${add}`))
        .child(div().text_color(t.ansi1).child(`−${del}`))))
      .child(div().flex_1().min_w(0))
      .when(files.length > 0, (el) => el.child(h_flex().gap(8).items_center().flex_none().mr(4)
        .child(div().text_size(12).text_color(t.muted).child(narrow ? `${viewed}/${files.length}` : `${viewed} / ${files.length} viewed`))
        .when(!narrow, (el) => el.child(div().w(64).h(6).rounded(3).bg(t.border).child(div().h_full().rounded(3).bg(t.ansi2).w(64 * viewed / Math.max(1, files.length)))))))
      .child(this.iconButton(t, "rv-fold", anyOpen ? "fold" : "unfold", anyOpen ? "Collapse all" : "Expand all", (cx) => this.setAllOpen(!anyOpen, cx)))
      .child(this.iconButton(t, "rv-layout", split ? "unified" : "split", split ? "Unified view" : "Split view", (cx) => { setShared("review.split", !split); this.splitView = !split; this.changed(cx); }))
      .child(div().id("rv-refresh").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
        .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh (r)")
        .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.manual = true; this.reload(cx); })
        .child(this.loading && this.manual ? svg(`${ICON}/refresh.svg`).size(14).spin(900) : svg(`${ICON}/refresh.svg`).size(14)))
      .child(div().id("rv-keys").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
        .text_size(13).font_semibold().text_color(this.keysOpen ? t.foreground : t.muted).when(this.keysOpen, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Keys (?)")
        .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); this.keysOpen = !this.keysOpen; cx.notify(); })
        .child("?"))
      .child(this.searchBox(t))
      .child(this.modePill(t))
      .child(this.sendMenu(t));
  }

  // Under a header that carries the rest of the bar (hostedBar): the two
  // revisions on the left, sending on the right.
  refBar(t) {
    this.narrow = (this.width ?? 1200) < 900;
    return h_flex().h(44).flex_none().px(PAD).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome).overflow_hidden()
      .when(this.files.length > 0, (el) => el.child(this.treeButton(t)))
      .child(this.refPicker(t, "base"))
      .child(this.iconButton(t, "rv-swap", "swap", this.head === null ? "Pick a branch or commit to compare to swap" : "Swap base and compare", (cx) => this.swap(cx), { disabled: this.head === null }))
      .child(this.refPicker(t, "head"))
      .child(div().flex_1().min_w(0))
      .child(this.searchBox(t))
      .child(this.modePill(t))
      .child(this.sendMenu(t));
  }

  treeButton(t) {
    const shown = this.treeShown();
    return this.iconButton(t, "rv-tree-toggle", "sidebar", shown ? "Hide file tree" : "Show file tree", (cx) => this.toggleTree(cx), { on: shown });
  }

  keysList(t) {
    return v_flex().w(400).p(8).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .on_mouse_down("left", stop)
      .child(div().px(6).pb(4).text_size(11.5).font_semibold().text_color(t.dim).child("Keys"))
      .children(KEYS.map(([key, what]) => h_flex().h(24).px(6).gap(10).items_center()
        .child(div().w(120).flex_none().text_size(12).font_family(this.mono).text_color(t.foreground).child(key))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(what))));
  }

  // ---- the bar in the pane header ------------------------------------------

  // github-pane draws a title and the view controls in this pane's header
  // row; the revisions and sending stay in the pane (refBar). It reads
  // "review.bar" and hands its clicks back through "review.do", both by tab.
  hostBar(cx) {
    if (!this.tab || !this.hosted) return;
    const { add, del, viewed, anyOpen } = this.sums ?? { add: 0, del: 0, viewed: 0, anyOpen: true };
    const bar = {
      folder: (this.root ?? this.cwd ?? "").split("/").filter(Boolean).pop() ?? "", keys: Boolean(this.keysOpen),
      ready: Boolean(this.cmp), files: this.files.length, add, del, viewed, anyOpen, split: this.split(),
      spinning: Boolean(this.loading && this.manual),
    };
    const text = JSON.stringify(bar);
    if (text !== this.barText) {
      this.barText = text;
      setShared("review.bar", { ...(shared("review.bar") ?? {}), [this.tab]: bar });
    }
    const a = shared("review.do")?.[this.tab];
    if (!a || a.at <= (this.lastAction ?? this.started)) return;
    this.lastAction = a.at;
    this.barAction(a.action, cx);
  }

  barAction(action, cx) {
    const { anyOpen } = this.sums ?? { anyOpen: true };
    switch (action) {
      case "fold": this.setAllOpen(!anyOpen, cx); break;
      case "layout": setShared("review.split", !this.split()); this.splitView = !this.split(); this.changed(cx); break;
      case "refresh": this.manual = true; this.reload(cx); break;
      case "keys": this.keysOpen = !this.keysOpen; this.closeMenu(cx); break;
    }
    cx.notify();
  }

  openMenu(which, cx) {
    if (which === "send" && !this.comments().length) return;
    this.menu = which;
    this.keysOpen = false;
    if (which !== "send") {
      this.refFilter.set_value("");
      this.refFilter.focus();
      this.loadRefs(cx);
    }
    cx.notify();
  }

  closeMenu(cx) {
    const ref = this.menu === "base" || this.menu === "head";
    this.menu = null;
    if (ref) this.refFilter.blur();
    this.takeKeys();
    cx.notify();
  }

  refLabel(which) {
    if (which === "base") return this.base ?? "…";
    return this.head ?? `${WORKTREE}${this.branch ? ` · ${this.branch}` : ""}`;
  }

  refPicker(t, which) {
    const openNow = this.menu === which;
    const trigger = h_flex().id(`rv-ref-${which}`).h(28).px(8).gap(6).items_center().rounded(6).cursor_pointer().min_w(0).flex_shrink(1).max_w(this.narrow ? 170 : 280)
      .border_1().border_color(openNow ? t.accent : t.border).bg(t.surface).hover((s) => s.bg(t.hover))
      .when(!this.narrow, (el) => el.child(div().text_size(12).text_color(t.dim).flex_none().child(which === "base" ? "base:" : "compare:")))
      .child(div().text_size(12.5).font_family(this.mono).truncate().child(this.refLabel(which)))
      .child(svg(`${ICON}/chevron-down.svg`).size(12).flex_none().text_color(t.dim));
    return Popover.new(`rv-pop-${which}`).open(openNow).anchor("bottom_left")
      .on_open_change((open, cx) => (open ? this.openMenu(which, cx) : this.closeMenu(cx)))
      .trigger(trigger)
      .content(openNow ? this.refList(t, which) : div());
  }

  refRows(which) {
    const q = this.refFilter.value().trim().toLowerCase();
    const rows = [];
    if (which === "head" && (!q || WORKTREE.toLowerCase().includes(q))) rows.push({ kind: "worktree", name: WORKTREE, rev: null, subject: "Committed and uncommitted changes, untracked files too" });
    for (const r of this.refs ?? []) {
      if (q && !r.name.toLowerCase().includes(q) && !(r.subject ?? "").toLowerCase().includes(q)) continue;
      rows.push({ ...r, rev: r.name });
      if (rows.length >= 150) break;
    }
    return rows;
  }

  pickFirst(cx) {
    if (!this.menu || this.menu === "send") return;
    const typed = this.refFilter.value().trim();
    const rows = this.refRows(this.menu);
    const exact = rows.find((r) => r.name === typed);
    const row = exact ?? (typed ? { rev: typed } : rows[0]);
    if (row) cx.spawn(async (cx) => this.pick(this.menu, row.rev, cx));
  }

  refList(t, which) {
    const typed = this.refFilter.value().trim();
    const rows = this.refRows(which);
    const current = which === "base" ? this.base : this.head;
    const row = (r, i) => h_flex().id(`rv-ref-${which}-${i}`).h(32).px(8).gap(8).items_center().rounded(6).cursor_pointer().flex_none()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); cx.spawn(async (cx) => this.pick(which, r.rev, cx)); })
      .child(svg(`${ICON}/${r.kind === "commit" ? "commit" : r.kind === "worktree" ? "pencil" : "branch"}.svg`).size(13).flex_none().text_color(r.kind === "remote" ? t.dim : t.muted))
      .child(div().flex_none().max_w(200).truncate().text_size(12.5).font_family(this.mono).text_color(t.foreground).child(r.name))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(r.subject ?? ""))
      .when(Boolean(r.when), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(r.when)))
      .when(r.rev === current, (el) => el.child(svg(`${ICON}/check.svg`).size(13).flex_none().text_color(t.accent)));
    const typedRow = typed && !rows.some((r) => r.name === typed)
      ? [h_flex().id(`rv-ref-${which}-typed`).h(32).px(8).gap(8).items_center().rounded(6).cursor_pointer().flex_none().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { cx.stop_propagation(); cx.spawn(async (cx) => this.pick(which, typed, cx)); })
        .child(svg(`${ICON}/commit.svg`).size(13).flex_none().text_color(t.muted))
        .child(div().text_size(12.5).child("Use revision "))
        .child(div().text_size(12.5).font_family(this.mono).truncate().child(typed))]
      : [];
    return v_flex().w(480).p(6).gap(6).rounded(10).border_1().border_color(t.border).bg(t.popover).text_color(t.foreground).font_family(UI)
      .on_mouse_down("left", stop)
      .child(h_flex().h(32).px(8).rounded(6).border_1().border_color(t.input).items_center().child(Input.new(this.refFilter).flex_1().text_size(12.5)))
      .child(v_flex().id(`rv-refs-${which}`).max_h(360).overflow_y_scrollbar()
        .children([...typedRow, ...rows.map(row)])
        .when(this.refs === null, (el) => el.child(div().px(8).py(6).text_size(12).text_color(t.dim).child("Loading refs…"))));
  }

  // No chat in this checkout: disabled. One: a click sends to it. Several: the list.
  sendMenu(t) {
    const count = this.comments().length;
    const chats = this.chats();
    const many = chats.length > 1;
    const live = count > 0 && chats.length > 0;
    const openNow = this.menu === "send" && many && count > 0;
    const green = this.dark ? "#238636" : "#1f883d";
    const repo = this.root ? this.root.replace(home(), "~") : "this repo";
    const tip = !chats.length ? `No chat open in ${repo}`
      : !count ? "No comments to send"
      : many ? `Send to a chat in ${repo} (ctrl-s)` : `Send to ${chats[0].name} (ctrl-s)`;
    const trigger = h_flex().id("rv-send").h(28).px(12).gap(6).items_center().rounded(6).flex_none().text_size(12.5).font_medium()
      .bg(live ? green : alpha(green, "66")).text_color(live ? "#ffffff" : alpha("#ffffff", "99")).border_1().border_color(alpha("#ffffff", "1a"))
      .when(live, (el) => el.cursor_pointer().hover((s) => s.bg(alpha(green, "e6"))))
      .when(!openNow, (el) => el.tooltip(tip))
      .child(svg(`${ICON}/send.svg`).size(13))
      .when(!this.narrow, (el) => el.child("Send comments"))
      .child(div().px(6).rounded(9).bg(alpha("#ffffff", "33")).text_size(11).child(String(count)))
      .when(many, (el) => el.child(svg(`${ICON}/chevron-down.svg`).size(12)));
    if (!many) {
      return trigger.on_mouse_down("left", stop)
        .on_click((_e, cx) => { cx.stop_propagation(); if (live) this.send(chats[0], cx); });
    }
    return Popover.new("rv-pop-send").open(openNow).anchor("bottom_right")
      .on_open_change((open, cx) => {
        if (open && count) { this.menu = "send"; this.sendSel = 0; this.keysOpen = false; } else this.menu = null;
        this.takeKeys();
        cx.notify();
      })
      .trigger(trigger)
      .content(openNow ? this.sendList(t, count, chats) : div());
  }

  sendList(t, count, chats) {
    const sel = Math.min(this.sendSel, chats.length - 1);
    const row = (c, i) => h_flex().id(`rv-chat-${i}`).h(40).px(10).gap(10).items_center().rounded(6).cursor_pointer().flex_none()
      .when(i === sel, (el) => el.bg(t.selected))
      .hover((s) => s.bg(i === sel ? t.selected : t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); this.send(c, cx); })
      .child(svg(`${ICON}/robot.svg`).size(15).flex_none().text_color(t.muted))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(c.name))
        .child(div().truncate().text_size(11).text_color(t.dim).child([c.cwd.replace(home(), "~"), c.space?.name].filter(Boolean).join(" · "))));
    return v_flex().w(340).p(6).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover).font_family(UI)
      .on_mouse_down("left", stop)
      .child(h_flex().px(10).pt(4).pb(6).gap(8).items_center()
        .child(div().flex_1().text_size(11.5).font_semibold().text_color(t.dim).child(`Send ${plural(count, "comment")} to`))
        .child(div().text_size(11).text_color(t.dim).child("ctrl-n ctrl-p ↵")))
      .child(v_flex().id("rv-chats").max_h(320).overflow_y_scrollbar().track_scroll(this.sendScroll)
        .children(chats.map(row)));
  }

  // ---- file header --------------------------------------------------------

  header(it, t, sticky) {
    const { f } = it;
    const map = this.viewedMap();
    const viewed = this.isViewed(f, map);
    const stale = !viewed && Boolean(map[f.path]) && Boolean(f.fp);
    const id = `${sticky ? "s" : "h"}${it.fi}`;
    const status = { A: ["added", t.ansi2], D: ["deleted", t.ansi1], R: ["renamed", t.ansi3] }[f.status];
    const total = (f.add ?? 0) + (f.del ?? 0);
    const greens = total ? Math.round((5 * (f.add ?? 0)) / Math.max(total, 5)) : 0;
    const reds = total ? Math.min(5 - greens, Math.round((5 * (f.del ?? 0)) / Math.max(total, 5))) : 0;
    const blocks = [...Array(greens).fill(t.ansi2), ...Array(reds).fill(t.ansi1)];
    while (blocks.length < 5) blocks.push(alpha(t.muted, "40"));
    const count = this.comments().filter((c) => c.path === f.path).length;
    const inner = h_flex().id(`rv-${id}`).size_full().pl(6).pr(8).gap(6).items_center().bg(t.surface)
      .border_1().border_color(this.selected(it) ? this.caret : t.border).rounded_t(6).when(!it.open, (el) => el.rounded_b(6))
      .cursor_pointer()
      .on_click((_e, cx) => this.toggle(f, cx))
      .child(div().size(26).flex_none().flex().items_center().justify_center().text_color(t.muted)
        .child(svg(`${ICON}/${it.open ? "chevron-down" : "chevron-right"}.svg`).size(14)))
      .child(div().min_w(0).truncate().text_size(12.5).font_family(this.mono).text_color(t.foreground)
        .child(f.old ? `${f.old} → ${f.path}` : f.path))
      .child(this.iconButton(t, `rv-copy-${id}`, "copy", "Copy path", (cx) => cx.write_to_clipboard(f.path), { size: 24 }))
      .when(Boolean(status), (el) => el.child(div().flex_none().px(6).rounded(8).text_size(10.5).text_color(status[1]).bg(alpha(status[1], "1f")).child(status[0])))
      .when(Boolean(f.untracked), (el) => el.child(div().flex_none().px(6).rounded(8).text_size(10.5).text_color(t.dim).bg(alpha(t.muted, "1f")).child("untracked")))
      .child(div().flex_1())
      .when(stale, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.ansi3).child("Changed since last viewed")))
      .child(h_flex().flex_none().gap(6).items_center().text_size(12).font_family(this.mono)
        .when((f.add ?? 0) > 0, (el) => el.child(div().text_color(t.ansi2).child(`+${f.add}`)))
        .when((f.del ?? 0) > 0, (el) => el.child(div().text_color(t.ansi1).child(`−${f.del}`)))
        .child(h_flex().gap(1).children(blocks.map((c) => div().size(8).rounded(2).bg(c)))))
      .child(h_flex().id(`rv-viewed-${id}`).h(28).px(8).gap(6).flex_none().items_center().rounded(6).text_size(12.5)
        .border_1().border_color(viewed ? alpha(t.accent, "80") : t.border).bg(viewed ? alpha(t.accent, "1f") : t.background)
        .when(Boolean(f.fp), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); this.setViewed(f, !viewed, cx); }))
        .on_mouse_down("left", stop)
        .child(div().size(14).flex_none().rounded(3).border_1().flex().items_center().justify_center()
          .border_color(viewed ? t.accent : t.input).bg(viewed ? t.accent : t.background)
          .when(viewed, (el) => el.child(svg(`${ICON}/check.svg`).size(11).text_color(t.accent_foreground))))
        .child(div().text_color(f.fp ? t.foreground : t.dim).child("Viewed")))
      .child(h_flex().flex_none().items_center()
        .child(this.iconButton(t, `rv-fc-${id}`, "comment", "Comment on this file", (cx) => this.fileComment(f, cx), { size: 26 }))
        .when(count > 0, (el) => el.child(div().text_size(11).text_color(t.muted).child(String(count)))));
    return sticky ? div().size_full().px(PAD).child(inner) : this.wrap(it, inner);
  }

  // ---- diff rows ----------------------------------------------------------

  // A row's code as colored spans: bat's colors for that version's line
  // when they match the line's text, else plain.
  spans(f, row, side) {
    const text = expandTabs(row.text);
    const n = side === "old" ? row.o : row.n;
    const line = (side === "old" ? f.hl?.old : f.hl?.new)?.[n - 1];
    // Colors from before an edit are used only while they spell the same line.
    if (line && line.map((s) => s[0]).join("") === text) return line;
    return [[text, null]];
  }

  // The code, one ROW-high line per wrapped piece (`starts`: where each begins).
  // `cursor`: the caret's column on this line, or null; `marks`: the search
  // matches on it; `sel`: the Visual selection's [from, to) columns on it.
  code(it, row, side, t, starts, cursor = null, marks = null, sel = null) {
    const p = this.palette, f = it.f;
    const spans = markSpans(this.spans(f, row, side), marks, cursor);
    const total = spans.reduce((k, s) => k + s[0].length, 0);
    const piece = ([text, fg, mark]) => div().flex_none().text_color(fg ? githubColor(fg, this.dark) : p.foreground)
      .when(mark === "match", (el) => el.bg(this.dark ? alpha(t.ansi3, "59") : "#fff8c5"))
      .when(mark === "current", (el) => el.bg(this.dark ? t.ansi3 : "#ffdf5d").text_color("#1f2328"))
      .child(text.replace(/ /g, " "));
    return v_flex().id(`rv-c-${it.i}-${side}`).flex_1().min_w(0).h_full().overflow_hidden().font_family(this.mono).text_size(CODE)
      .cursor_text().on_mouse_down("left", (e, cx) => this.clickCode(it, row, side, starts, e, cx))
      .children(starts.map((from, i) => {
        const to = starts[i + 1] ?? total;
        const last = i === starts.length - 1;
        let line = h_flex().h(ROW).flex_none().items_center();
        // The selection behind the text (to the line break on the line's last piece).
        const a = sel ? Math.max(sel[0], from) : 0, b = sel ? Math.min(sel[1], last ? to + 1 : to) : 0;
        if (b > a) line = line.relative().child(div().absolute().top(0).left((a - from) * this.cell).w((b - a) * this.cell).h(ROW).bg(t.selection));
        line = line.children(sliceSpans(spans, from, to).map(piece));
        if (cursor == null || cursor < from || (cursor >= to && !last)) return line;
        // Laid over the text, not cut into it: the line keeps its layout.
        if (this.mode === "insert") return line.relative().child(div().absolute().top(1).left((cursor - from) * this.cell).w(2).h(ROW - 2).bg(this.caret));
        const under = sliceSpans(spans, cursor, cursor + 1)[0]?.[0] ?? "";
        return line.relative().child(div().absolute().top(1).left((cursor - from) * this.cell).w(this.cell).h(ROW - 2).flex().items_center()
          .rounded(2).bg(this.caret).text_color(this.caretText).child(under.replace(/ /g, " ")));
      }));
  }

  // The caret's column when the cursor is on this item's `row` (a split
  // row: on that half), else null.
  caretCol(it, row, side) {
    const c = this.cursor;
    if (!c || c.i !== it.i || !row) return null;
    if (it.kind === "pair" && c.key[0] !== (side === "old" ? "o" : "n")) return null;
    const text = expandTabs(row.text);
    // Insert's caret may stand after the last character.
    return this.mode === "insert" ? Math.min(c.want, text.length) : clampCol(text, c.want);
  }

  // The Visual selection's columns on a row, or null.
  selCols(f, row, side) {
    const m = this.sel;
    if (!m || m.path !== f.path) return null;
    return m.cols.get(side === "old" ? `o:${row.o}` : `n:${row.n}`) ?? null;
  }

  // Which mode the keys are in, and whether this view can be edited.
  modePill(t) {
    const names = { normal: "NORMAL", insert: "INSERT", visual: "VISUAL", vline: "V-LINE" };
    const tint = this.mode === "insert" ? t.ansi2 : this.mode === "normal" ? t.muted : t.ansi5;
    return h_flex().flex_none().gap(6).items_center()
      .when(this.head !== null || Boolean(this.on), (el) => el.child(div().text_size(11).text_color(t.dim).child("read-only")))
      .child(div().id("rv-mode").h(22).px(8).flex().items_center().rounded(5).text_size(11).font_semibold().font_family(this.mono)
        .text_color(tint).bg(alpha(tint, "26")).child(names[this.mode] ?? "NORMAL"));
  }

  selected(it) {
    return this.cursor?.i === it.i;
  }

  inRange(f, side, n) {
    const c = this.composer;
    return Boolean(c && c.side === side && c.path === f.path && n != null && n >= c.start && n <= c.end);
  }

  // A line number; clicking it comments on `line` (default: this number) of `side`.
  number(it, t, n, side, kind, key, line = n, active = false) {
    const p = this.palette;
    const bg = kind === "add" ? p.additionGutter : kind === "del" ? p.deletionGutter : null;
    const fg = kind === "add" ? p.additionMarker : kind === "del" ? p.deletionMarker : p.muted;
    return div().id(`rv-n-${it.i}-${key}`).w(this.numW).h_full().flex_none()
      .font_family(this.mono).text_size(CODE).text_color(fg)
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(active, (el) => el.bg(alpha(t.accent, "40")).text_color(t.foreground))
      .when(n != null, (el) => el.cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
        .on_click((e, cx) => {
          cx.stop_propagation();
          if (!e.modifiers?.shift) this.cursorTo(it.f.path, side, line);
          this.lineClick(it.f, side, line, Boolean(e.modifiers?.shift), cx);
        }))
      .child(div().h(ROW).pr(10).flex().items_center().justify_end().child(n == null ? "" : String(n)));
  }

  marker(kind) {
    const p = this.palette;
    return div().w(MARK).h_full().flex_none().font_family(this.mono).text_size(CODE)
      .text_color(kind === "add" ? p.additionMarker : p.deletionMarker)
      .child(div().h(ROW).flex().items_center().justify_center().child(kind === "add" ? "+" : kind === "del" ? "−" : ""));
  }

  unifiedRow(it, t) {
    const { f, row } = it;
    const p = this.palette;
    const side = row.k === "del" ? "old" : "new";
    const n = side === "old" ? row.o : row.n;
    const bg = row.k === "add" ? p.addition : row.k === "del" ? p.deletion : null;
    const picked = this.inRange(f, side, n);
    const caret = this.caretCol(it, row, side);
    return this.sides(t, h_flex().size_full().overflow_hidden())
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(picked, (el) => el.bg(alpha(t.ansi3, "33")))
      .child(this.number(it, t, row.o, side, row.k, "o", n, caret != null))
      .child(this.number(it, t, row.n, side, row.k, "n", n, caret != null))
      .child(this.marker(row.k))
      .child(this.code(it, row, side, t, it.w, caret, this.matchAt.get(`${it.i}:${side}`), this.selCols(f, row, side)));
  }

  half(it, t, row, side, key, starts) {
    const p = this.palette;
    if (!row) return div().flex_1().min_w(0).h_full().bg(alpha(t.muted, "14"));
    const kind = row.k === "ctx" ? "ctx" : side === "old" ? "del" : "add";
    const n = side === "old" ? row.o : row.n;
    const bg = kind === "add" ? p.addition : kind === "del" ? p.deletion : null;
    const caret = this.caretCol(it, row, side);
    return h_flex().flex_1().min_w(0).h_full().overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(this.inRange(it.f, side, n), (el) => el.bg(alpha(t.ansi3, "33")))
      .child(this.number(it, t, n, side, kind, key, n, caret != null))
      .child(this.marker(kind))
      .child(this.code(it, row, side, t, starts, caret, this.matchAt.get(`${it.i}:${side}`), this.selCols(it.f, row, side)));
  }

  splitRow(it, t) {
    return this.sides(t, h_flex().size_full().overflow_hidden())
      .child(this.half(it, t, it.l, "old", "l", it.wl))
      .child(div().w(1).h_full().flex_none().bg(t.border))
      .child(this.half(it, t, it.r, "new", "r", it.wr));
  }

  hunkRow(it, t) {
    const { hunk: h, f, hi } = it;
    const can = it.hidden > 0;
    const gutter = this.splitFor(f) ? this.numW : this.numW * 2;
    const sel = can && this.selected(it);
    return this.sides(t, h_flex().size_full().bg(alpha(t.accent, sel ? "33" : "14")))
      .when(sel, (el) => el.border_1().border_color(this.caret))
      .child(div().id(`rv-x-${it.i}`).w(gutter).h_full().flex_none().flex().items_center().justify_center().bg(sel ? this.caret : alpha(t.accent, "26"))
        .text_color(sel ? this.caretText : t.accent)
        .when(can, (el) => el.cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
          .tooltip(`Show ${Math.min(STEP, it.hidden)} more lines`)
          .on_click((_e, cx) => { cx.stop_propagation(); this.expand(f, hi, cx); }))
        .child(can ? svg(`${ICON}/unfold.svg`).size(14) : div()))
      .child(div().flex_1().min_w(0).px(10).truncate().font_family(this.mono).text_size(CODE).text_color(t.muted)
        .child(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.context ? " " + h.context : ""}`));
  }

  tailRow(it, t) {
    const gutter = this.splitFor(it.f) ? this.numW : this.numW * 2;
    const sel = this.selected(it);
    return this.sides(t, h_flex().size_full().bg(alpha(t.accent, sel ? "33" : "14")))
      .when(sel, (el) => el.border_1().border_color(this.caret))
      .child(div().id(`rv-x-${it.i}`).w(gutter).h_full().flex_none().flex().items_center().justify_center().bg(sel ? this.caret : alpha(t.accent, "26"))
        .text_color(sel ? this.caretText : t.accent).cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
        .tooltip(`Show ${Math.min(STEP, it.hidden)} more lines`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.expand(it.f, "tail", cx); })
        .child(svg(`${ICON}/unfold.svg`).size(14)))
      .child(div().px(10).text_size(12).text_color(t.dim).child(`${plural(it.hidden, "more line")} to the end of the file`));
  }

  // ---- comment cards ------------------------------------------------------

  label(c) {
    if (c.side == null) return "Comment on file";
    const lines = c.start === c.end ? `Line ${c.start}` : `Lines ${c.start}–${c.end}`;
    return c.side === "old" ? `${lines} (old)` : lines;
  }

  note(it, t) {
    const { c } = it;
    return this.sides(t, v_flex().size_full().px(12).py(8).bg(t.background))
      .child(v_flex().size_full().rounded(6).border_1().border_color(t.border).bg(t.surface).px(10).py(6).gap(2).overflow_hidden()
        .child(h_flex().h(22).gap(6).items_center().flex_none()
          .child(svg(`${ICON}/comment.svg`).size(12).text_color(t.dim))
          .child(div().text_size(11.5).text_color(it.outdated ? t.ansi3 : t.dim).child(it.outdated ? `${it.outdated} · ${where(c)}` : this.label(c)))
          .child(div().flex_1())
          .child(this.iconButton(t, `rv-edit-${c.id}`, "pencil", "Edit", (cx) => this.editComment(c, cx), { size: 22 }))
          .child(this.iconButton(t, `rv-del-${c.id}`, "x", "Delete", (cx) => this.deleteComment(c, cx), { size: 22 })))
        .children(c.text.split("\n").map((l) => div().text_size(13).line_height("19px").text_color(t.foreground).child(l || " "))));
  }

  composerCard(it, t) {
    const c = this.composer;
    const what = c.side == null ? `Comment on ${it.f.path}` : `${this.label(c)} · shift-click a line number to extend`;
    return this.sides(t, v_flex().size_full().px(12).py(8).bg(t.background))
      .child(v_flex().size_full().rounded(6).border_1().border_color(t.accent).bg(t.surface).p(8).gap(8)
        .on_mouse_down("left", stop)
        .child(div().text_size(11.5).text_color(t.dim).truncate().child(what))
        .child(Textarea.new(this.draft).h(84).text_size(13).text_color(t.foreground))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1())
          .child(this.button(t, "rv-cancel", "Cancel", (cx) => this.cancelComposer(cx)))
          .child(this.button(t, "rv-save", c.edit ? "Update comment" : "Add comment", (cx) => this.saveComment(cx), { primary: true }))));
  }
}
