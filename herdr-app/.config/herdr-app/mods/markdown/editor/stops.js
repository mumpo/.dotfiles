// Where the cursor can be and how it moves, over a model from blocks.js.
// A position is a source offset: a visible character, or a cell's `ins`
// when it shows nothing. No host calls, so `node --test` covers it.

import { charLen, lineOf } from "./blocks.js";

// A line's normal-mode positions in order: {off, cell, empty?}.
export function positions(model, line) {
  model.pos ??= new Map();
  let p = model.pos.get(line);
  if (p) return p;
  const li = model.info[line];
  p = [];
  li.cells.forEach((c, ci) => {
    if (c.stops.length) for (const o of c.stops) p.push({ off: o, cell: ci });
    else p.push({ off: c.ins, cell: ci, empty: true });
  });
  if (!p.length && li.kind !== "code" && li.kind !== "front" && !(li.kind === "table" && !li.nav)) p.push({ off: li.ins, cell: 0, empty: true });
  model.pos.set(line, p);
  return p;
}

// Where typing can go in a cell: before each visible character, after the
// last one (or the cell's `ins` when it's empty).
export function carets(model, c) {
  if (!c.stops.length) return [c.ins];
  const last = c.stops.at(-1);
  return [...c.stops, last + charLen(model.text, last)];
}

// The cell of a line that `off` is in (the nearest one).
export function cellAt(model, line, off) {
  const cells = model.info[line].cells;
  if (!cells.length) return -1;
  let best = 0;
  for (let i = 0; i < cells.length; i++) if (off >= cells[i].a - 1) best = i;
  return best;
}

// {line, k, pos} for `off`: the last position at or before it on its line.
export function locate(model, off) {
  const line = lineOf(model, off);
  const p = positions(model, line);
  let k = 0;
  for (let i = 0; i < p.length; i++) if (p[i].off <= off) k = i;
  return { line, k, pos: p[k] ?? null, list: p };
}

// The column j / k try to keep: the index in the line, and in a table the cell and index in it.
export function columnOf(model, off) {
  const { line, k, list } = locate(model, off);
  const pos = list[k];
  if (!pos) return { flat: 0, cell: 0, idx: 0 };
  const first = list.findIndex((p) => p.cell === pos.cell);
  return { flat: k, cell: pos.cell, idx: k - first, table: model.info[line].kind === "table" };
}

// The position on `line` for a wanted column.
export function atColumn(model, line, want) {
  const p = positions(model, line);
  if (!p.length) return model.info[line].ins;
  if (want.table && model.info[line].kind === "table") {
    const cell = Math.min(want.cell, model.info[line].cells.length - 1);
    const mine = p.filter((x) => x.cell === cell);
    return mine[Math.min(want.idx, mine.length - 1)].off;
  }
  return p[Math.min(want.flat, p.length - 1)].off;
}

// The next line (dir 1) or previous (-1) that j / k stop on, or -1.
export function navLine(model, line, dir) {
  for (let i = line + dir; i >= 0 && i < model.info.length; i += dir) if (model.info[i].nav && positions(model, i).length) return i;
  return -1;
}

export function firstNav(model) {
  const i = model.info.findIndex((li, n) => li.nav && positions(model, n).length);
  return i < 0 ? 0 : i;
}

export function lastNav(model) {
  for (let i = model.info.length - 1; i >= 0; i--) if (model.info[i].nav && positions(model, i).length) return i;
  return 0;
}

// ---- words over the whole document ------------------------------------------

// Every position in order: {off, ch, line, cell}, with {sep: true} between
// lines and cells (whitespace to a word motion). An empty cell or line is
// an entry with `ch: ""`, a word of its own as an empty line is in vim.
export function sequence(model) {
  if (model.seq) return model.seq;
  const seq = [];
  const index = new Map();
  model.info.forEach((li, line) => {
    if (!li.nav) return;
    const p = positions(model, line);
    if (!p.length) return;
    let cell = -1;
    for (const x of p) {
      if (x.cell !== cell) { seq.push({ sep: true, line }); cell = x.cell; }
      index.set(x.off, seq.length);
      seq.push({ off: x.off, ch: x.empty ? "" : model.text.slice(x.off, x.off + charLen(model.text, x.off)), line, cell: x.cell });
    }
  });
  seq.push({ sep: true, line: model.info.length });
  model.seq = seq;
  model.seqIndex = index;
  return seq;
}

export function seqIndex(model, off) {
  sequence(model);
  if (model.seqIndex.has(off)) return model.seqIndex.get(off);
  // A position not in the sequence (a blank line's): the nearest one after it.
  const seq = model.seq;
  for (let i = 0; i < seq.length; i++) if (!seq[i].sep && seq[i].off >= off) return i;
  return seq.length - 1;
}

const WORD = /[\p{L}\p{N}_]/u;
export function cls(e, big = false) {
  if (!e || e.sep) return 0;
  if (e.ch === "") return 3;
  if (/\s/.test(e.ch)) return 0;
  if (big) return 1;
  return WORD.test(e.ch) ? 1 : 2;
}

function lastReal(seq) {
  for (let i = seq.length - 1; i >= 0; i--) if (!seq[i].sep) return i;
  return 0;
}

export function wordFwd(model, off, big) {
  const seq = sequence(model);
  let i = seqIndex(model, off);
  const c = cls(seq[i], big);
  if (c === 3) i++;
  else if (c) while (i < seq.length && cls(seq[i], big) === c) i++;
  while (i < seq.length && cls(seq[i], big) === 0) i++;
  if (i >= seq.length) return seq[lastReal(seq)].off;
  return seq[i].off;
}

export function wordEnd(model, off, big) {
  const seq = sequence(model);
  let i = seqIndex(model, off) + 1;
  while (i < seq.length && (cls(seq[i], big) === 0 || cls(seq[i], big) === 3)) i++;
  if (i >= seq.length) return seq[lastReal(seq)].off;
  const c = cls(seq[i], big);
  while (i + 1 < seq.length && cls(seq[i + 1], big) === c) i++;
  return seq[i].off;
}

export function wordBack(model, off, big) {
  const seq = sequence(model);
  let i = seqIndex(model, off) - 1;
  while (i > 0 && cls(seq[i], big) === 0) i--;
  if (i <= 0) {
    const first = seq.findIndex((e) => !e.sep);
    return seq[first < 0 ? 0 : first].off;
  }
  const c = cls(seq[i], big);
  if (c !== 3) while (i > 0 && cls(seq[i - 1], big) === c) i--;
  return seq[i].off;
}

// The position before / after `off` in document order (null at the ends).
export function stepPos(model, off, dir) {
  const seq = sequence(model);
  for (let i = seqIndex(model, off) + dir; i >= 0 && i < seq.length; i += dir) if (!seq[i].sep) return seq[i].off;
  return null;
}

// ---- within a line -------------------------------------------------------------

// f / t / F / T: the target position on the line, or null.
export function findChar(model, off, ch, kind, count = 1) {
  const { k, list } = locate(model, off);
  const fwd = kind === "f" || kind === "t";
  const text = model.text;
  let i = k, found = -1;
  for (let n = 0; n < count; n++) {
    let j = i + (fwd ? 1 : -1);
    // t / T repeated from right before a match skip it, as vim's ; does.
    if ((kind === "t" || kind === "T") && n === 0 && list[j] && text.startsWith(ch, list[j].off)) j += fwd ? 1 : -1;
    for (; j >= 0 && j < list.length; j += fwd ? 1 : -1) {
      if (!list[j].empty && text.startsWith(ch, list[j].off)) break;
    }
    if (j < 0 || j >= list.length) return null;
    i = found = j;
  }
  if (found < 0) return null;
  if (kind === "t") found--;
  if (kind === "T") found++;
  return list[Math.max(0, Math.min(list.length - 1, found))].off;
}

// iw / aw / i" / a( ...: [from, to] positions (inclusive) on the cursor's line, or null.
export function textObject(model, off, inner, ch) {
  const { k, list } = locate(model, off);
  if (!list.length) return null;
  const text = model.text;
  const chars = list.map((p) => (p.empty ? "" : text.slice(p.off, p.off + charLen(text, p.off))));
  if (ch === "w" || ch === "W") {
    const big = ch === "W";
    const c = (i) => (chars[i] === "" ? 3 : /\s/.test(chars[i]) ? 0 : big ? 1 : WORD.test(chars[i]) ? 1 : 2);
    const same = (i, at) => list[i].cell === list[at].cell && c(i) === c(at);
    let a = k, b = k;
    while (a > 0 && same(a - 1, k)) a--;
    while (b + 1 < list.length && same(b + 1, k)) b++;
    if (!inner) {
      let e = b;
      while (e + 1 < list.length && list[e + 1].cell === list[k].cell && c(e + 1) === 0) e++;
      if (e > b) b = e;
      else while (a > 0 && list[a - 1].cell === list[k].cell && c(a - 1) === 0) a--;
    }
    return [list[a].off, list[b].off];
  }
  const pairs = { "(": ["(", ")"], ")": ["(", ")"], b: ["(", ")"], "[": ["[", "]"], "]": ["[", "]"], "{": ["{", "}"], "}": ["{", "}"], B: ["{", "}"], "<": ["<", ">"], ">": ["<", ">"] };
  let open = -1, close = -1;
  if (pairs[ch]) {
    const [o, cl] = pairs[ch];
    let depth = 0;
    for (let i = k; i >= 0; i--) {
      if (chars[i] === cl && i !== k) depth++;
      else if (chars[i] === o) { if (depth === 0) { open = i; break; } depth--; }
    }
    if (open < 0) return null;
    depth = 0;
    for (let i = open + 1; i < chars.length; i++) {
      if (chars[i] === o) depth++;
      else if (chars[i] === cl) { if (depth === 0) { close = i; break; } depth--; }
    }
  } else if (ch === '"' || ch === "'" || ch === "`") {
    const at = chars.map((c, i) => (c === ch ? i : -1)).filter((i) => i >= 0);
    for (let n = 0; n + 1 < at.length; n += 2) if (at[n] <= k && k <= at[n + 1]) { open = at[n]; close = at[n + 1]; break; }
    if (open < 0) {
      const next = at.findIndex((i) => i > k);
      if (next >= 0 && next + 1 < at.length) { open = at[next]; close = at[next + 1]; }
    }
  } else return null;
  if (open < 0 || close < 0) return null;
  if (inner) {
    if (close - open < 2) return null;
    return [list[open + 1].off, list[close - 1].off];
  }
  return [list[open].off, list[close].off];
}

// The visible text of positions [a, b] (inclusive): lines joined by "\n", cells by " | ".
export function visibleText(model, a, b) {
  const seq = sequence(model);
  let out = "", line = -1, cell = -1;
  for (let i = seqIndex(model, a); i < seq.length; i++) {
    const e = seq[i];
    if (e.sep) continue;
    if (e.off > b) break;
    if (line >= 0 && e.line !== line) out += "\n";
    else if (cell >= 0 && e.cell !== cell) out += " | ";
    line = e.line;
    cell = e.cell;
    out += e.ch;
  }
  return out;
}
