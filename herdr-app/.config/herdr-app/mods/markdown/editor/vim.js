// The Markdown editor's vim: modes (normal, insert, visual, visual line), counts,
// operators with motions and text objects, a register, undo. The text is the
// only state; `cur` is a source offset (a position from stops.js in normal
// mode, a caret in insert). `key(k, ch)` returns effects for the view
// ({changed, yank, link, search, help, center, half, flush}). Insert also
// turns typed markup into blocks and runs the "/" menu (format.js). No host
// calls, so `node --test` covers it.

import { charLen, lineOf, parse } from "./blocks.js";
import * as S from "./stops.js";
import * as E from "./edit.js";
import * as F from "./format.js";

const UNDO = 300;

export class Vim {
  constructor(text = "") {
    this.mode = "normal";
    this.pending = null;
    this.count = "";
    this.reg = null; // {text} | {lines, block}
    this.undoStack = [];
    this.redoStack = [];
    this.lastFind = null;
    this.anchor = null;
    this.want = null;
    this.ins = null; // the insert session: {text, cur, saved}
    this.menu = null; // the "/" menu: {at (the "/"), sel}
    this.pattern = null;
    this.fx = {};
    this.setText(text);
    this.cur = this.snap(0);
  }

  setText(text) {
    this.text = text;
    this.m = parse(text);
    this.matchCache = null;
  }

  // ---- positions ----------------------------------------------------------------

  // A normal-mode position at or near `off`.
  snap(off) {
    const m = this.m;
    off = Math.max(0, Math.min(off, m.text.length));
    const line = lineOf(m, off);
    const p = S.positions(m, line);
    if (p.length) {
      let best = p[0];
      for (const x of p) if (x.off <= off) best = x;
      return best.off;
    }
    let to = S.navLine(m, line, 1);
    if (to < 0) to = S.navLine(m, line, -1);
    if (to < 0) return m.info[line]?.ins ?? 0;
    return S.positions(m, to)[0].off;
  }

  // An insert caret at or near `off`, on its line.
  snapCaret(off) {
    const line = lineOf(this.m, off);
    const c = E.lineCarets(this.m, line);
    let best = c[0];
    for (const x of c) if (Math.abs(x - off) < Math.abs(best - off)) best = x;
    return best ?? off;
  }

  line() { return lineOf(this.m, this.cur); }
  col() { return S.columnOf(this.m, this.cur); }

  // ---- changes and undo ---------------------------------------------------------

  save() {
    this.undoStack.push({ text: this.text, cur: this.cur });
    if (this.undoStack.length > UNDO) this.undoStack.shift();
    this.redoStack = [];
  }

  // Applies an edit result; outside Insert it's an undo step.
  change(res, { save = this.mode !== "insert" } = {}) {
    if (!res) return false;
    if (res.text !== this.text) {
      if (save) this.save();
      this.setText(res.text);
      this.fx.changed = true;
    }
    this.cur = res.cur;
    return true;
  }

  // The file changed under the view: `text` with the cursor at `cur`. It's an undo step.
  replace(text, cur) {
    this.undoStack.push({ text: this.text, cur: this.cur });
    if (this.undoStack.length > UNDO) this.undoStack.shift();
    this.setText(text);
    if (this.mode === "insert") {
      this.cur = this.snapCaret(cur);
      if (this.ins) this.ins.text = null;
    } else {
      if (this.mode !== "normal") { this.mode = "normal"; this.anchor = null; }
      this.cur = this.snap(cur);
    }
  }

  undo() {
    const u = this.undoStack.pop();
    if (!u) return;
    this.redoStack.push({ text: this.text, cur: this.cur });
    this.setText(u.text);
    this.cur = this.snap(u.cur);
    this.fx.changed = true;
  }

  redo() {
    const r = this.redoStack.pop();
    if (!r) return;
    this.undoStack.push({ text: this.text, cur: this.cur });
    this.setText(r.text);
    this.cur = this.snap(r.cur);
    this.fx.changed = true;
  }

  // ---- modes ------------------------------------------------------------------------

  enterInsert(caret, saved = false) {
    if (!saved) this.save();
    this.ins = { text: this.text, saved: !saved };
    this.mode = "insert";
    this.anchor = null;
    this.cur = this.snapCaret(caret);
  }

  leaveInsert() {
    if (this.ins && this.ins.saved && this.ins.text === this.text) this.undoStack.pop();
    this.ins = null;
    this.mode = "normal";
    let cur = E.leaveInsert(this.m, this.cur);
    const bi = E.tableOf(this.m, lineOf(this.m, cur));
    if (bi >= 0) {
      const f = E.formatTable(this.m, bi, cur);
      if (f && f.text !== this.text) { this.setText(f.text); cur = f.cur; this.fx.changed = true; }
    }
    this.cur = this.snap(cur);
    this.want = null;
    this.fx.flush = true;
  }

  // Where i / a / I / A put the caret.
  caretFor(kind) {
    const m = this.m, line = this.line();
    const li = m.info[line];
    const ci = S.cellAt(m, line, this.cur);
    const cell = ci >= 0 ? li.cells[ci] : null;
    if (!cell) return li.ins;
    if (!cell.stops.length) return cell.ins;
    const table = li.kind === "table";
    const cells = table ? [cell] : li.cells;
    if (kind === "i") return this.cur;
    if (kind === "a") return cell.stops.includes(this.cur) ? this.cur + charLen(m.text, this.cur) : this.cur;
    if (kind === "I") return cells[0].stops[0] ?? cells[0].ins;
    const last = cells.at(-1);
    return last.stops.length ? last.stops.at(-1) + charLen(m.text, last.stops.at(-1)) : last.ins;
  }

  // ---- keys -----------------------------------------------------------------------

  // `k`: the keystroke ("ctrl-d", "escape", "j"); `ch`: the character it types, if any.
  key(k, ch = null) {
    this.fx = {};
    if (this.mode === "insert") this.insertKey(k, ch);
    else this.normalKey(k, ch);
    if (this.mode !== "insert" && this.mode !== "visual" && this.mode !== "vline") this.cur = this.snap(this.cur);
    this.checkMenu();
    return this.fx;
  }

  insertKey(k, ch) {
    const m = this.m;
    if (this.menu && this.menuKey(k)) return;
    switch (k) {
      case "escape": this.leaveInsert(); return;
      case "backspace": this.change(E.backspace(m, this.cur)); return;
      case "delete": this.change(E.deleteChar(m, this.cur)); return;
      case "enter": this.change(E.enter(m, this.cur)); return;
      case "shift-enter": this.change(E.softBreak(m, this.cur)); return;
      case "tab": this.change(E.tab(m, this.cur, false)); return;
      case "shift-tab": this.change(E.tab(m, this.cur, true)); return;
      case "left":
      case "right": {
        const c = E.lineCarets(m, this.line());
        const i = c.indexOf(this.cur);
        const j = Math.max(0, Math.min(c.length - 1, (i < 0 ? 0 : i) + (k === "left" ? -1 : 1)));
        this.cur = c[j];
        return;
      }
      case "up":
      case "down": {
        const line = this.line();
        const c = E.lineCarets(m, line);
        const i = Math.max(0, c.indexOf(this.cur));
        const to = S.navLine(m, line, k === "up" ? -1 : 1);
        if (to < 0) return;
        const d = E.lineCarets(m, to);
        this.cur = d[Math.min(i, d.length - 1)];
        return;
      }
      case "home":
      case "cmd-left": this.cur = E.lineCarets(m, this.line())[0]; return;
      case "end":
      case "cmd-right": this.cur = E.lineCarets(m, this.line()).at(-1); return;
      case "ctrl-w":
      case "alt-backspace": this.deleteBack(true); return;
      case "ctrl-u":
      case "cmd-backspace": this.deleteBack(false); return;
    }
    if (!ch) return;
    if (ch === " ") {
      const block = F.spaceMarkup(m, this.cur);
      if (block) { this.change(block); return; }
    }
    if (ch === "/" && !this.menu && F.opensMenu(m, this.cur)) {
      const at = this.cur;
      this.change(E.insertText(m, at, "/"));
      this.menu = { at, sel: 0 };
      return;
    }
    this.change(F.typedMarkup(m, this.cur, ch) ?? E.insertText(m, this.cur, ch));
  }

  // ---- the "/" menu ------------------------------------------------------------------

  // What was typed after the "/".
  menuQuery() {
    return this.menu ? this.text.slice(this.menu.at + 1, this.cur) : "";
  }

  menuItems() {
    return this.menu ? F.blockMatches(this.menuQuery()) : [];
  }

  // ↑ ↓ pick, ↵ ⇥ take, Esc closes the menu (Insert stays). Other keys type into the query.
  menuKey(k) {
    const items = this.menuItems();
    switch (k) {
      case "up": case "ctrl-p": this.menu.sel = (this.menu.sel - 1 + items.length) % Math.max(1, items.length); return true;
      case "down": case "ctrl-n": this.menu.sel = (this.menu.sel + 1) % Math.max(1, items.length); return true;
      case "enter": case "tab":
        if (!items.length) { this.menu = null; return false; }
        this.pickMenu(this.menu.sel);
        return true;
      case "escape": this.menu = null; return true;
    }
    return false;
  }

  // The menu's `i`th item: the "/query" goes and the line becomes that block.
  pickMenu(i) {
    const item = this.menuItems()[i];
    const menu = this.menu;
    this.menu = null;
    if (item && menu) this.change(F.pickBlock(this.m, menu.at, this.cur, item.kind));
  }

  // A pick with the pointer, outside a key: its effects for the view.
  clickMenu(i) {
    this.fx = {};
    this.pickMenu(i);
    return this.fx;
  }

  // The menu closes when the "/" goes, the caret leaves its line, or nothing matches a query with a space in it.
  checkMenu() {
    const menu = this.menu;
    if (!menu) return;
    const q = this.menuQuery();
    const gone = this.mode !== "insert" || this.text[menu.at] !== "/" || this.cur <= menu.at || q.includes("\n") || lineOf(this.m, menu.at) !== this.line();
    if (gone || (/\s/.test(q) && !this.menuItems().length)) { this.menu = null; return; }
    menu.sel = Math.min(menu.sel, Math.max(0, this.menuItems().length - 1));
  }

  // ctrl-w / ctrl-u in Insert: the word before the caret, or all of the cell before it.
  deleteBack(word) {
    const m = this.m, line = this.line();
    const ci = S.cellAt(m, line, this.cur);
    if (ci < 0) return;
    const before = m.info[line].cells[ci].stops.filter((o) => o < this.cur);
    if (!before.length) { this.change(E.backspace(m, this.cur)); return; }
    let i = before.length - 1;
    if (word) {
      const c = (o) => S.cls({ ch: m.text.slice(o, o + charLen(m.text, o)) });
      while (i > 0 && c(before[i]) === 0) i--;
      const k = c(before[i]);
      while (i > 0 && c(before[i - 1]) === k) i--;
    } else i = 0;
    this.change(E.deleteRange(m, before[i], before.at(-1)));
  }

  normalKey(k, ch) {
    const visual = this.mode === "visual" || this.mode === "vline";
    const p = this.pending;
    if (k === "escape") {
      this.pending = null;
      this.count = "";
      if (visual) { this.mode = "normal"; this.anchor = null; }
      return;
    }
    if (p?.sub) { this.pending = null; this.subKey(p, k, ch); return; }
    if (ch && /^[0-9]$/.test(ch) && (ch !== "0" || this.count) && !k.startsWith("ctrl-")) { this.count += ch; return; }
    const counted = Boolean(this.count);
    const n = Math.max(1, Number(this.count || 1));
    this.count = "";
    if (p?.op) {
      if (ch === p.op || (p.op === "c" && ch === "c")) { this.pending = null; this.lineOp(p.op, n * p.n); return; }
      if (ch === "i" || ch === "a") { this.pending = { ...p, n: n * p.n, sub: ch }; return; }
      const mv = this.motion(k, ch, n * p.n, true, counted);
      if (mv === "more") return;
      this.pending = null;
      if (mv) this.applyOp(p.op, mv, ch);
      return;
    }
    if (visual && this.visualKey(k, ch, n)) return;
    if (!visual && this.commandKey(k, ch, n, counted)) return;
    const mv = this.motion(k, ch, n, false, counted);
    if (mv && mv !== "more") this.moveTo(mv);
  }

  // The second key of g, z, r, f / t / F / T, and the text objects.
  subKey(p, k, ch) {
    const m = this.m, n = p.n || 1;
    const visual = this.mode === "visual" || this.mode === "vline";
    let mv = null;
    switch (p.sub) {
      case "f": case "t": case "F": case "T": {
        if (!ch) return;
        this.lastFind = { kind: p.sub, ch };
        const to = S.findChar(m, this.cur, ch, p.sub, n);
        if (to == null) return;
        mv = { to, incl: true };
        break;
      }
      case "g":
        if (ch === "g") {
          const line = p.counted ? this.lineNumber(n) : S.firstNav(m);
          mv = { to: S.atColumn(m, line, { flat: 0 }), line: true };
        } else if (ch === "x" && !p.op) { this.fx.link = this.cur; return; }
        else return;
        break;
      case "i":
      case "a": {
        const r = S.textObject(m, this.cur, p.sub === "i", ch);
        if (!r) return;
        if (visual) { this.anchor = r[0]; this.cur = r[1]; return; }
        mv = { range: r };
        break;
      }
      case "r":
        if (ch) this.change(E.replaceChar(m, this.cur, ch));
        return;
      case "z":
        if (ch === "z") this.fx.center = true;
        return;
    }
    if (!mv) return;
    if (p.op) this.applyOp(p.op, mv, null);
    else this.moveTo(mv);
  }

  // A 1-based source line number, as the nearest line j / k stop on.
  lineNumber(n) {
    const m = this.m;
    const line = Math.max(0, Math.min(m.lines.length - 1, n - 1));
    if (m.info[line].nav && S.positions(m, line).length) return line;
    const down = S.navLine(m, line, 1);
    return down >= 0 ? down : Math.max(0, S.navLine(m, line, -1));
  }

  // A motion: {to, incl?, line?} | {range} | "more" (another key first) | null.
  motion(k, ch, n, op, counted) {
    const m = this.m, cur = this.cur;
    const more = (sub) => { this.pending = { ...(this.pending ?? {}), n, sub, counted }; return "more"; };
    const want = () => this.want ?? S.columnOf(m, cur);
    switch (ch ?? k) {
      case "h": case "left": case "backspace": {
        const { k: i, list } = S.locate(m, cur);
        if (i === 0) return null;
        if (op) return { range: [list[Math.max(0, i - n)].off, list[i - 1].off] };
        return { to: list[Math.max(0, i - n)].off };
      }
      case "l": case "right": case "space": case " ": {
        const { k: i, list } = S.locate(m, cur);
        if (op) return list[i].empty ? null : { range: [cur, list[Math.min(list.length - 1, i + n - 1)].off] };
        return { to: list[Math.min(list.length - 1, i + n)].off };
      }
      case "j": case "down": case "k": case "up": case "ctrl-n": case "ctrl-p": {
        const dir = ch === "j" || k === "down" || k === "ctrl-n" ? 1 : -1;
        let line = this.line();
        for (let i = 0; i < n; i++) {
          const to = S.navLine(m, line, dir);
          if (to < 0) break;
          line = to;
        }
        if (line === this.line() && !op) return null;
        this.want = want();
        return { to: S.atColumn(m, line, this.want), line: true, keepWant: true };
      }
      case "w": case "W": {
        let to = cur;
        for (let i = 0; i < n; i++) to = S.wordFwd(m, to, ch === "W");
        if (op && lineOf(m, to) !== this.line()) {
          const list = S.positions(m, this.line());
          return { to: list.at(-1).off, incl: true };
        }
        if (op && to === cur) return { to, incl: true };
        return { to };
      }
      case "b": case "B": {
        let to = cur;
        for (let i = 0; i < n; i++) to = S.wordBack(m, to, ch === "B");
        return { to };
      }
      case "e": case "E": {
        let to = cur;
        for (let i = 0; i < n; i++) to = S.wordEnd(m, to, ch === "E");
        return { to, incl: true };
      }
      case "0": case "^": case "home":
        return { to: S.positions(m, this.line())[0].off };
      case "$": case "end": {
        let line = this.line();
        for (let i = 1; i < n; i++) { const to = S.navLine(m, line, 1); if (to >= 0) line = to; }
        const list = S.positions(m, line);
        this.want = { flat: Infinity, cell: Infinity, idx: Infinity, table: false };
        return { to: list.at(-1).off, incl: true, keepWant: true };
      }
      case "G": {
        const line = counted ? this.lineNumber(n) : S.lastNav(m);
        return { to: S.atColumn(m, line, { flat: 0 }), line: true };
      }
      case "}": case "{": {
        const dir = ch === "}" ? 1 : -1;
        const li = m.info[this.line()];
        let block = li.block;
        let line = this.line();
        for (let i = 0; i < n; i++) {
          let to = line;
          do { to = S.navLine(m, to, dir); } while (to >= 0 && m.info[to].block === block && block >= 0);
          if (to < 0) break;
          block = m.info[to].block;
          if (dir < 0) while (S.navLine(m, to, -1) >= 0 && m.info[S.navLine(m, to, -1)].block === block) to = S.navLine(m, to, -1);
          line = to;
        }
        if (line === this.line()) return null;
        return { to: S.positions(m, line)[0].off, line: true };
      }
      case "f": case "t": case "F": case "T":
        return more(ch);
      case "g":
        return more("g");
      case ";": case ",": {
        if (!this.lastFind) return null;
        const flip = { f: "F", F: "f", t: "T", T: "t" };
        const kind = ch === "," ? flip[this.lastFind.kind] : this.lastFind.kind;
        const to = S.findChar(m, cur, this.lastFind.ch, kind, n);
        return to == null ? null : { to, incl: true };
      }
    }
    return null;
  }

  moveTo(mv) {
    if (mv.range) { this.cur = mv.range[0]; this.want = null; return; }
    this.cur = mv.to;
    if (!mv.keepWant) this.want = null;
  }

  // An operator over a motion.
  applyOp(op, mv, key) {
    const m = this.m, cur = this.cur;
    if (mv.line) {
      const a = lineOf(m, cur), b = lineOf(m, mv.to);
      this.lineOp(op, null, Math.min(a, b), Math.max(a, b));
      return;
    }
    let a, b;
    if (mv.range) [a, b] = mv.range;
    else if (mv.to >= cur) {
      // cw changes to the end of the word, as ce does.
      let to = mv.to;
      if (op === "c" && (key === "w" || key === "W") && !mv.incl && S.cls({ ch: m.text[cur] }) !== 0) {
        to = S.stepPos(m, to, -1) ?? to;
        b = to;
      } else b = mv.incl ? to : S.stepPos(m, to, -1);
      a = cur;
      if (mv.to === cur && !mv.incl) return;
    } else {
      a = mv.to;
      b = S.stepPos(m, cur, -1);
    }
    if (b == null || b < a) return;
    this.rangeOp(op, a, b);
  }

  rangeOp(op, a, b) {
    const m = this.m;
    const text = S.visibleText(m, a, b);
    if (op === "y") { this.reg = { text }; this.fx.yank = text; this.cur = a; return; }
    if (op === ">" || op === "<") { this.change(E.indentLines(m, lineOf(m, a), lineOf(m, b), op === ">" ? 1 : -1, this.cur)); return; }
    this.reg = { text };
    this.fx.yank = text;
    if (op === "d") { this.change(E.deleteRange(m, a, b)); return; }
    if (op === "c") {
      this.save();
      const res = E.deleteRange(m, a, b);
      if (res) { this.setText(res.text); this.fx.changed = true; }
      this.cur = res ? res.cur : a;
      this.enterInsert(res ? res.cur : a, true);
    }
  }

  // dd / yy / cc / >> / << over `n` lines from the cursor, or lines l1..l2.
  lineOp(op, n, l1 = null, l2 = null) {
    const m = this.m;
    if (l1 == null) {
      l1 = this.line();
      l2 = l1;
      for (let i = 1; i < n; i++) { const to = S.navLine(m, l2, 1); if (to < 0) break; l2 = to; }
    }
    if (op === ">" || op === "<") { this.change(E.indentLines(m, l1, l2, op === ">" ? 1 : -1, this.cur)); return; }
    if (op === "y") {
      this.reg = E.yankLines(m, l1, l2);
      this.fx.yank = this.reg.lines.join("\n");
      return;
    }
    if (op === "d") {
      const res = E.deleteLines(m, l1, l2);
      this.reg = res.removed;
      this.fx.yank = res.removed.lines.join("\n");
      this.save();
      this.setText(res.text);
      this.fx.changed = true;
      let line = Math.min(res.line, this.m.lines.length - 1);
      if (!this.m.info[line].nav) {
        const below = S.navLine(this.m, line, 1), above = S.navLine(this.m, line, -1);
        line = below >= 0 ? below : above >= 0 ? above : line;
      }
      this.cur = this.snap(this.m.starts[line]);
      const p = S.positions(this.m, lineOf(this.m, this.cur));
      if (p.length) this.cur = p[0].off;
      return;
    }
    if (op === "c") {
      // cc / S: empty the lines' text (in a table, the cursor's cell) and type there.
      const li = m.info[l1];
      let a, b;
      if (li.kind === "table" && l1 === l2) {
        const c = li.cells[Math.max(0, S.cellAt(m, l1, this.cur))];
        if (!c.stops.length) { this.enterInsert(c.ins); return; }
        a = c.stops[0]; b = c.stops.at(-1);
      } else {
        const first = S.positions(m, l1), last = S.positions(m, l2);
        if (!first.length || first[0].empty && first.length === 1 && l1 === l2) { this.enterInsert(first[0]?.off ?? li.ins); return; }
        a = first.find((x) => !x.empty)?.off ?? first[0].off;
        b = [...last].reverse().find((x) => !x.empty)?.off ?? last.at(-1).off;
      }
      this.rangeOp("c", a, b);
    }
  }

  // Normal-mode commands that aren't motions; false for keys left to motion().
  commandKey(k, ch, n, counted) {
    const m = this.m;
    const key = ch ?? k;
    switch (key) {
      case "i": case "a": case "I": case "A": {
        const li = m.info[this.line()];
        if (li.kind === "hr") { this.save(); this.change(E.openLine(m, this.line(), true), { save: false }); this.enterInsert(this.cur, true); return true; }
        this.enterInsert(this.caretFor(key));
        return true;
      }
      case "o": case "O": {
        const before = this.text;
        this.save();
        const res = E.openLine(m, this.line(), key === "o");
        if (!res) { this.undoStack.pop(); return true; }
        this.setText(res.text);
        if (res.text !== before) this.fx.changed = true;
        this.enterInsert(res.cur, true);
        return true;
      }
      case "x": case "delete": case "s": {
        const { k: i, list } = S.locate(m, this.cur);
        const pos = list[i];
        if (!pos || pos.empty) { if (key === "s") this.enterInsert(this.cur); return true; }
        let j = i;
        while (j + 1 < list.length && j - i + 1 < n && list[j + 1].cell === pos.cell) j++;
        this.rangeOp(key === "s" ? "c" : "d", pos.off, list[j].off);
        return true;
      }
      case "X": {
        const { k: i, list } = S.locate(m, this.cur);
        if (i === 0) return true;
        this.rangeOp("d", list[Math.max(0, i - n)].off, list[i - 1].off);
        return true;
      }
      case "S": this.lineOp("c", n); return true;
      case "D": case "C": {
        const { k: i, list } = S.locate(m, this.cur);
        const pos = list[i];
        if (!pos || pos.empty) { if (key === "C") this.enterInsert(this.cur); return true; }
        const table = m.info[this.line()].kind === "table";
        let j = i;
        while (j + 1 < list.length && (!table || list[j + 1].cell === pos.cell)) j++;
        this.rangeOp(key === "D" ? "d" : "c", pos.off, list[j].off);
        return true;
      }
      case "Y": this.lineOp("y", n); return true;
      case "d": case "c": case "y": case ">": case "<":
        this.pending = { op: key, n };
        return true;
      case "r": this.pending = { sub: "r", n }; return true;
      case "z": this.pending = { sub: "z", n }; return true;
      case "p": case "P": this.put(key === "P"); return true;
      case "J": {
        let did = false;
        for (let i = 0; i < Math.max(1, n - 1 || 1); i++) {
          const res = E.joinLines(this.m, this.line());
          if (!res) break;
          if (!did) this.save();
          did = true;
          this.change(res, { save: false });
        }
        return true;
      }
      case "u": this.undo(); return true;
      case "ctrl-r": this.redo(); return true;
      case "v": this.mode = "visual"; this.anchor = this.cur; return true;
      case "V": this.mode = "vline"; this.anchor = this.cur; return true;
      case "/": this.fx.search = true; return true;
      case "n": case "N": this.nextMatch(key === "n" ? 1 : -1, n); return true;
      case "?": this.fx.help = true; return true;
      case "ctrl-d": this.fx.half = 1; return true;
      case "ctrl-u": this.fx.half = -1; return true;
    }
    return false;
  }

  put(before) {
    const m = this.m;
    if (!this.reg) return;
    if (this.reg.lines) { this.change(E.putLines(m, this.line(), this.reg, before)); this.cur = this.snap(this.cur); return; }
    this.change(E.putChars(m, this.cur, this.reg.text, before));
  }

  // Keys in Visual and Visual line; false for keys left to motion().
  visualKey(k, ch, n) {
    const m = this.m;
    const key = ch ?? k;
    const line = this.mode === "vline";
    const [a, b] = this.cur < this.anchor ? [this.cur, this.anchor] : [this.anchor, this.cur];
    const la = lineOf(m, a), lb = lineOf(m, b);
    const done = () => { this.mode = "normal"; this.anchor = null; };
    switch (key) {
      case "o": { const t = this.anchor; this.anchor = this.cur; this.cur = t; return true; }
      case "v": if (line) this.mode = "visual"; else done(); return true;
      case "V": if (!line) this.mode = "vline"; else done(); return true;
      case "i": case "a": this.pending = { sub: key, n }; return true;
      case "y": done(); if (line) this.lineOp("y", null, la, lb); else this.rangeOp("y", a, b); this.cur = line ? this.snap(m.starts[la]) : a; return true;
      case "d": case "x": case "delete": done(); if (line) this.lineOp("d", null, la, lb); else this.rangeOp("d", a, b); return true;
      case "c": case "s": done(); if (line) this.lineOp("c", null, la, lb); else this.rangeOp("c", a, b); return true;
      case ">": case "<": done(); this.lineOp(key, null, la, lb); return true;
      case "J": {
        done();
        this.save();
        for (let i = la; i < lb; i++) { const r = E.joinLines(this.m, la); if (!r) break; this.change(r, { save: false }); }
        return true;
      }
      case "p": case "P": {
        if (!this.reg) return true;
        const reg = this.reg;
        done();
        if (line) this.lineOp("d", null, la, lb); else this.rangeOp("d", a, b);
        this.reg = reg;
        this.put(true);
        return true;
      }
    }
    return false;
  }

  // ---- search --------------------------------------------------------------------

  setSearch(pattern) {
    this.pattern = pattern || null;
    this.matchCache = null;
  }

  // Matches over the visible text: [{a, b}] (b exclusive), each within a line.
  matches() {
    if (!this.pattern) return [];
    if (this.matchCache) return this.matchCache;
    let re;
    const flags = /[A-Z]/.test(this.pattern) ? "g" : "gi";
    try { re = new RegExp(this.pattern, flags); } catch { re = new RegExp(this.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags); }
    const m = this.m, out = [];
    m.info.forEach((li, line) => {
      if (!li.nav) return;
      const p = S.positions(m, line).filter((x) => !x.empty);
      if (!p.length) return;
      let str = "";
      const at = [];
      for (const x of p) {
        const c = m.text.slice(x.off, x.off + charLen(m.text, x.off));
        for (let i = 0; i < c.length; i++) at.push(x.off + i);
        str += c;
      }
      for (const hit of str.matchAll(re)) {
        if (!hit[0].length) continue;
        const a = at[hit.index], last = at[hit.index + hit[0].length - 1];
        out.push({ a, b: last + 1 });
      }
    });
    this.matchCache = out;
    return out;
  }

  nextMatch(dir, n = 1) {
    const list = this.matches();
    if (!list.length) return;
    for (let i = 0; i < n; i++) {
      const next = dir > 0 ? list.find((x) => x.a > this.cur) ?? list[0] : [...list].reverse().find((x) => x.a < this.cur) ?? list.at(-1);
      this.cur = next.a;
    }
    this.cur = this.snap(this.cur);
    this.want = null;
  }

  // ---- what the view paints -------------------------------------------------------

  // Source ranges [a, b) of the selection, each a run within one cell.
  selection() {
    if (this.mode !== "visual" && this.mode !== "vline") return [];
    const m = this.m;
    const [a, b] = this.cur < this.anchor ? [this.cur, this.anchor] : [this.anchor, this.cur];
    const la = lineOf(m, a), lb = lineOf(m, b);
    const out = [];
    for (let line = la; line <= lb; line++) {
      for (const c of m.info[line].cells) {
        let run = null;
        for (const o of c.stops) {
          const inside = this.mode === "vline" || (o >= a && o <= b);
          if (!inside) continue;
          const end = o + charLen(m.text, o);
          if (run && run[1] === o) run[1] = end;
          else if (run && m.text.slice(run[1], o).trim() === "" ) run[1] = end;
          else { if (run) out.push(run); run = [o, end]; }
        }
        if (run) out.push(run);
      }
    }
    return out;
  }

  // Lines the selection covers (for the gutter).
  selectedLines() {
    if (this.mode !== "visual" && this.mode !== "vline") return null;
    const a = lineOf(this.m, Math.min(this.cur, this.anchor)), b = lineOf(this.m, Math.max(this.cur, this.anchor));
    return [a, b];
  }

  // A click: the cursor to the nearest position, or a selection from a drag.
  click(off, end = null) {
    this.pending = null;
    if (this.mode === "insert") {
      if (end == null) { this.cur = this.snapCaret(off); return; }
      this.leaveInsert();
    }
    if (end != null && end > off) {
      this.mode = "visual";
      this.anchor = this.snap(off);
      this.cur = this.snap(Math.max(off, end - 1));
      return;
    }
    if (this.mode === "visual" || this.mode === "vline") { this.mode = "normal"; this.anchor = null; }
    this.cur = this.snap(off);
    this.want = null;
  }

  // Type a pasted text (Insert), or put it after the cursor (Normal).
  paste(text) {
    this.fx = {};
    if (!text) return this.fx;
    if (this.mode === "insert") this.change(E.insertText(this.m, this.cur, text));
    else this.change(E.putChars(this.m, this.cur, text, false));
    return this.fx;
  }
}
