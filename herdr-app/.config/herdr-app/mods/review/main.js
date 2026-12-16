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

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Popover, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, nextCommand, notify, panes, props, run, setShared, settings, shared, spaces, theme, watchFolder } from "herdr";
import { Scroller } from "./scroller.js";
import { githubColor, githubTheme } from "./github-theme.js";
import { repository } from "./git.js";
import { contextRows, fingerprint, gapAfter, gapBefore, pairRows, parsePatch, sliceSpans, wrapPoints } from "./diff.js";
import { expandTabs, highlight } from "./highlight.js";
import { formatComments, where } from "./format.js";

const ICON = "mods/review";
const UI = "Inter Variable";
const PAD = 16;
const ROW = 20;
const HEADER = 44;
const HUNK = 30;
const GAP = 14;
const END = 6;
const COMPOSER = 176;
const MARK = 18;
const CODE = 12;
const CELL = 7.2;
const STEP = 20;
// Diffs longer than this wait for "Load diff", as on GitHub.
const LARGE = 1500;
const WORKTREE = "Working tree";
// Files drawn per page; "Show more" adds another page.
const PAGE = 300;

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
  const modCwd = pane && !pane.terminal ? shared("chat.cwd")?.[pane.tab] ?? shared("review.root")?.[pane.tab] : null;
  return { cwd: modCwd || pane?.cwd || f?.cwd || space?.folder || home(), on: space?.machine ?? null, space: space?.id ?? null };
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
    this.gen = 0;
    this.files = [];
    this.cmp = null;
    this.root = null;
    this.base = null;
    this.head = null; // null: the working tree
    this.branch = null;
    this.error = null;
    this.loading = false;
    this.open = new Map(); // path -> bool, over the default (open unless viewed)
    this.expanded = new Map(); // path -> {[hunk index | "tail"]: lines}
    this.forced = new Set(); // large diffs loaded anyway
    this.limit = PAGE;
    this.menu = null; // "base" | "head" | "send"
    this.refs = null;
    this.composer = null; // {path, side, start, end, anchor, edit}
    this.items = [];
    this.sig = null;
    this.refFilter = InputState.new({ placeholder: "Filter branches and commits, or type a revision" });
    this.refFilter.on("change", (_e, cx) => cx.notify());
    this.refFilter.on("submit", (_e, cx) => this.pickFirst(cx));
    this.draft = TextareaState.new({ rows: 4, placeholder: "Leave a comment  (⌘↵ to save, Esc to cancel)" });
    this.draft.set_rows(4);
    this.draft.on("submit", (e, cx) => {
      if (!e.secondary) return;
      this.saveComment(cx);
    });
    if (checking()) return;
    if (p.overlay) {
      cx.spawn(async () => openReview(p.overlay));
      return;
    }
    cx.spawn(async (cx) => this.identify(cx));
    cx.spawn(async () => {
      for (;;) if (await nextCommand() === "focus") this.handle.focus();
    });
    cx.spawn(async (cx) => this.start(cx));
    cx.timer.every(150, (cx) => this.tick(cx));
  }

  async close() {
    if (!this.tab) return;
    const roots = { ...(shared("review.root") ?? {}) };
    delete roots[this.tab];
    setShared("review.root", roots);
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
      [this.base, this.branch] = await Promise.all([this.git.defaultBase(), this.git.current()]);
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
        this.files = cmp.files.map((f) => this.prepare(f, before.get(f.path)));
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
        if (!changed.some((p) => !p.includes("/.git/") || /\/\.git\/(HEAD|packed-refs|refs\/)/.test(p))) continue;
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
    this.scroll.top = 0;
    this.dirty = true;
  }

  // ---- comments -----------------------------------------------------------

  lineClick(f, side, line, extend, cx) {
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

  // Open chats, this repo's first, then this space's.
  chats() {
    const cwds = shared("chat.cwd") ?? {};
    const tabs = spaces().flatMap((s) => (s.tabs ?? []).map((t) => ({ ...t, spaceInfo: s })));
    const seen = new Set();
    const out = [];
    for (const p of panes().filter((p) => p.mod === "chat")) {
      if (seen.has(p.tab)) continue;
      seen.add(p.tab);
      const tab = tabs.find((t) => t.id === p.tab);
      if (!tab) continue;
      const cwd = cwds[p.tab] ?? "";
      out.push({ tab: p.tab, name: tab.name || "Chat", space: tab.spaceInfo, cwd, here: Boolean(this.root) && (cwd === this.root || cwd.startsWith(this.root + "/")) });
    }
    const rank = (c) => (c.here ? 0 : 2) + (c.space.id === this.space ? 0 : 1);
    return out.sort((a, b) => rank(a) - rank(b));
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
    this.numW = Math.max(36, String(maxLine).length * CELL + 18);
    const inner = W - 2 * PAD - 2;
    const codeW = split ? (inner - 1) / 2 - this.numW - MARK : inner - 2 * this.numW - MARK;
    this.cols = Math.max(12, Math.floor((codeW - 8) / CELL) - 1);
    const cache = this.fileItems ?? new Map();
    const fresh = new Map();
    const view = `${split}|${W}|${this.cols}|${JSON.stringify([...this.forced])}`;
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
      this.fileBody(f, fi, open, mine, split, W, items);
      fresh.set(f.path, { key, items: items.slice(at) });
    });
    this.fileItems = fresh;
    if (this.files.length > this.limit) items.push({ kind: "more", rest: this.files.length - this.limit, h: 56 });
    items.forEach((it, i) => { it.i = i; });
    this.items = items;
    this.headers = new Map(items.filter((it) => it.kind === "header").map((it) => [it.fi, it]));
    this.scroll.measure(items.map((it) => it.h));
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
    const wrap = (r) => (r ? wrapPoints(expandTabs(r.text), this.cols) : [0]);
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
    if (this.dirty) this.flush(cx);
    this.loadVisible(cx);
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

    let body;
    if (this.error && !this.cmp) body = this.message(t, this.error, true);
    else if (!this.cmp || !this.scroll.sizes) body = this.message(t, "Loading…");
    else if (!this.files.length) body = this.message(t, this.head === null ? "No changes against the base, in commits or in the working tree." : "These two revisions have no differences.");
    else {
      const view = this.scroll.view(t, (i) => this.item(this.items[i], t));
      body = div().relative().flex_1().min_h(0).w_full().flex().flex_col().child(view).child(this.sticky(t));
    }

    return v_flex().id("review").size_full()
      .on_size_change((size, cx) => { const w = size.width / (settings().zoom ?? 1); if (w !== this.width) { this.width = w; cx.notify(); } }).bg(t.background).text_color(t.foreground).font_family(UI).text_size(13)
      .track_focus(this.handle)
      .on_mouse_down("left", () => { if (!this.composer) this.handle.focus(); })
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape" && this.composer) { this.cancelComposer(cx); cx.stop_propagation(); }
        else if (e.keystroke === "cmd-r" || (e.keystroke === "r" && !this.composer)) { this.manual = true; this.reload(cx); cx.stop_propagation(); }
      })
      .child(this.topBar(t))
      .when(Boolean(this.error && this.cmp), (el) => el.child(div().px(PAD).py(6).text_size(12).text_color(t.blocked).bg(alpha(t.blocked, "14")).child(this.error)))
      .child(body);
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
      case "large": return this.wrap(it, this.sides(t, h_flex().size_full().px(16).gap(10).items_center()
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
      .child(this.sendMenu(t));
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
      .on_open_change((open, cx) => {
        this.menu = open ? which : null;
        if (open) {
          this.refFilter.set_value("");
          this.refFilter.focus();
          this.loadRefs(cx);
        }
        cx.notify();
      })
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

  sendMenu(t) {
    const count = this.comments().length;
    const openNow = this.menu === "send";
    const green = this.dark ? "#238636" : "#1f883d";
    const trigger = h_flex().id("rv-send").h(28).px(12).gap(6).items_center().rounded(6).flex_none().text_size(12.5).font_medium()
      .bg(count ? green : alpha(green, "66")).text_color("#ffffff").border_1().border_color(alpha("#ffffff", "1a"))
      .when(count > 0, (el) => el.cursor_pointer().hover((s) => s.bg(alpha(green, "e6"))))
      .child(svg(`${ICON}/send.svg`).size(13))
      .when(!this.narrow, (el) => el.child("Send comments"))
      .child(div().px(6).rounded(9).bg(alpha("#ffffff", "33")).text_size(11).child(String(count)))
      .child(svg(`${ICON}/chevron-down.svg`).size(12));
    return Popover.new("rv-pop-send").open(openNow && count > 0).anchor("bottom_right")
      .on_open_change((open, cx) => { this.menu = open && this.comments().length ? "send" : null; cx.notify(); })
      .trigger(trigger)
      .content(openNow && count ? this.sendList(t, count) : div());
  }

  sendList(t, count) {
    const chats = this.chats();
    const row = (id, icon, title, detail, action) => h_flex().id(id).h(40).px(10).gap(10).items_center().rounded(6).cursor_pointer().flex_none()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(`${ICON}/${icon}.svg`).size(15).flex_none().text_color(t.muted))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12.5).text_color(t.foreground).child(title))
        .when(Boolean(detail), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(detail))));
    return v_flex().w(340).p(6).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover).font_family(UI)
      .on_mouse_down("left", stop)
      .child(div().px(10).pt(4).pb(6).text_size(11.5).font_semibold().text_color(t.dim).child(`Send ${plural(count, "comment")} to`))
      .child(v_flex().id("rv-chats").max_h(320).overflow_y_scrollbar()
        .children(chats.map((c, i) => row(`rv-chat-${i}`, "robot", c.name, [c.cwd ? c.cwd.replace(home(), "~") : null, c.space?.name].filter(Boolean).join(" · "), (cx) => this.send(c, cx))))
        .when(!chats.length, (el) => el.child(div().px(10).py(6).text_size(12).text_color(t.dim).child("No chat tabs open."))))
      .child(div().h(1).mx(4).my(4).bg(t.border))
      .child(row("rv-chat-new", "plus", "New chat", this.root ? this.root.replace(home(), "~") : null, (cx) => this.send(null, cx)));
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
      .border_1().border_color(t.border).rounded_t(6).when(!it.open, (el) => el.rounded_b(6))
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
    if (line && line.reduce((k, s) => k + s[0].length, 0) === text.length) return line;
    return [[text, null]];
  }

  // The code, one ROW-high line per wrapped piece (`starts`: where each begins).
  code(f, row, side, t, starts) {
    const p = this.palette;
    const spans = this.spans(f, row, side);
    const total = spans.reduce((k, s) => k + s[0].length, 0);
    return v_flex().flex_1().min_w(0).h_full().overflow_hidden().font_family(this.mono).text_size(CODE)
      .children(starts.map((from, i) => h_flex().h(ROW).flex_none().items_center()
        .children(sliceSpans(spans, from, starts[i + 1] ?? total).map(([text, fg]) =>
          div().flex_none().text_color(fg ? githubColor(fg, this.dark) : p.foreground).child(text.replace(/ /g, " "))))));
  }

  inRange(f, side, n) {
    const c = this.composer;
    return Boolean(c && c.side === side && c.path === f.path && n != null && n >= c.start && n <= c.end);
  }

  // A line number; clicking it comments on `line` (default: this number) of `side`.
  number(it, t, n, side, kind, key, line = n) {
    const p = this.palette;
    const bg = kind === "add" ? p.additionGutter : kind === "del" ? p.deletionGutter : null;
    const fg = kind === "add" ? p.additionMarker : kind === "del" ? p.deletionMarker : p.muted;
    return div().id(`rv-n-${it.i}-${key}`).w(this.numW).h_full().flex_none()
      .font_family(this.mono).text_size(CODE).text_color(fg)
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(n != null, (el) => el.cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
        .on_click((e, cx) => { cx.stop_propagation(); this.lineClick(it.f, side, line, Boolean(e.modifiers?.shift), cx); }))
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
    return this.sides(t, h_flex().size_full().overflow_hidden())
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(picked, (el) => el.bg(alpha(t.ansi3, "33")))
      .child(this.number(it, t, row.o, side, row.k, "o", n))
      .child(this.number(it, t, row.n, side, row.k, "n", n))
      .child(this.marker(row.k))
      .child(this.code(f, row, side, t, it.w));
  }

  half(it, t, row, side, key, starts) {
    const p = this.palette;
    if (!row) return div().flex_1().min_w(0).h_full().bg(alpha(t.muted, "14"));
    const kind = row.k === "ctx" ? "ctx" : side === "old" ? "del" : "add";
    const n = side === "old" ? row.o : row.n;
    const bg = kind === "add" ? p.addition : kind === "del" ? p.deletion : null;
    return h_flex().flex_1().min_w(0).h_full().overflow_hidden()
      .when(Boolean(bg), (el) => el.bg(bg))
      .when(this.inRange(it.f, side, n), (el) => el.bg(alpha(t.ansi3, "33")))
      .child(this.number(it, t, n, side, kind, key))
      .child(this.marker(kind))
      .child(this.code(it.f, row, side, t, starts));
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
    const gutter = this.split() ? this.numW : this.numW * 2;
    return this.sides(t, h_flex().size_full().bg(alpha(t.accent, "14")))
      .child(div().id(`rv-x-${it.i}`).w(gutter).h_full().flex_none().flex().items_center().justify_center().bg(alpha(t.accent, "26"))
        .text_color(t.accent)
        .when(can, (el) => el.cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
          .tooltip(`Show ${Math.min(STEP, it.hidden)} more lines`)
          .on_click((_e, cx) => { cx.stop_propagation(); this.expand(f, hi, cx); }))
        .child(can ? svg(`${ICON}/unfold.svg`).size(14) : div()))
      .child(div().flex_1().min_w(0).px(10).truncate().font_family(this.mono).text_size(CODE).text_color(t.muted)
        .child(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@${h.context ? " " + h.context : ""}`));
  }

  tailRow(it, t) {
    const gutter = this.split() ? this.numW : this.numW * 2;
    return this.sides(t, h_flex().size_full().bg(alpha(t.accent, "14")))
      .child(div().id(`rv-x-${it.i}`).w(gutter).h_full().flex_none().flex().items_center().justify_center().bg(alpha(t.accent, "26"))
        .text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.accent).text_color(t.accent_foreground))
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
        .children(c.text.split("\n").map((l) => div().text_size(13).line_height(19).text_color(t.foreground).child(l || " "))));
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
