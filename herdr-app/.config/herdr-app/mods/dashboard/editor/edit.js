// Edits on the markdown source that keep its structure: what typing,
// Backspace, Enter and Tab do in a paragraph, a list, a quote, a table or
// code, and the line and range deletes the vim keys need. Each takes a model
// (blocks.js) and returns {text, cur} (cur: a source offset in the new text)
// or null when there's nothing to do. No host calls, so `node --test` covers it.

import { BULLET, blank, cellSpans, charLen, isDelimRow, lineOf, parse } from "./blocks.js";
import { carets, cellAt, positions } from "./stops.js";

export const splice = (s, a, b, r = "") => s.slice(0, a) + r + s.slice(b);

const lineEnd = (m, i) => m.starts[i] + m.lines[i].length;
const JOINABLE = new Set(["para", "heading", "list", "quote", "blank"]);

// Removes the markup a delete left empty around `p`: `****`, `~~~~`, a
// pair of backticks, `[](…)`. Returns {text, p}.
export function tidy(s, p) {
  for (let again = true; again;) {
    again = false;
    let l = p, r = p;
    while (l > 0 && s[l - 1] === s[p - 1] && /[*_~`]/.test(s[l - 1])) l--;
    while (r < s.length && s[r] === s[p] && /[*_~`]/.test(s[r])) r++;
    if (p > 0 && p < s.length && l < p && r > p && s[p - 1] === s[p] && p - l === r - p && (s[p] !== "~" || p - l <= 2) && p - l <= 3) {
      s = splice(s, l, r);
      p = l;
      again = true;
      continue;
    }
    if (s[p - 1] === "[" && s[p] === "]" && s[p - 2] !== "!" && s[p + 1] === "(") {
      const close = s.indexOf(")", p + 1);
      const nl = s.indexOf("\n", p);
      if (close >= 0 && (nl < 0 || close < nl)) { s = splice(s, p - 1, close + 1); p -= 1; again = true; }
    }
  }
  return { text: s, p };
}

// The cell of `off` on its line, and that line's info.
function where(m, off) {
  const line = lineOf(m, off);
  const li = m.info[line];
  const ci = cellAt(m, line, off);
  return { line, li, cell: ci >= 0 ? li.cells[ci] : null, ci };
}

const escapeCell = (s) => s.replace(/\r?\n/g, " ").replace(/(^|[^\\])\|/g, "$1\\|");

// ---- typing -------------------------------------------------------------------

export function insertText(m, caret, str) {
  const { li } = where(m, caret);
  if (li.kind === "table") str = escapeCell(str);
  return { text: splice(m.text, caret, caret, str), cur: caret + str.length };
}

// Backspace in Insert.
export function backspace(m, caret) {
  const s = m.text;
  const { line, li, cell } = where(m, caret);
  if (cell) {
    const prev = cell.stops.filter((o) => o < caret).at(-1);
    if (prev !== undefined) {
      const a = escapeOf(s, cell, prev);
      const t = tidy(splice(s, a, prev + charLen(s, prev)), a);
      return { text: t.text, cur: t.p };
    }
  }
  const st = m.starts[line];
  if (li.kind === "table") return null;
  if (li.kind === "code") {
    const above = m.info[line - 1];
    if (above && above.kind === "code" && above.block === li.block && above.cells.length) return { text: splice(s, st - 1, st), cur: st - 1 };
    return null;
  }
  if (li.kind === "heading" && cell && cell.a > st && !m.blocks[li.block].setext) return { text: splice(s, st, cell.a), cur: st };
  if (li.item && cell) return { text: splice(s, st, cell.a), cur: st };
  if (li.kind === "quote" && li.quote) {
    const first = line === m.blocks[li.block].from;
    if (first) return { text: splice(s, st, st + li.quote.length), cur: st };
    return { text: splice(s, st - 1, st + li.quote.length, "\n\n"), cur: st + 1 };
  }
  // A paragraph's soft line break, or the block above.
  const a = cell ? cell.a : st;
  const above = m.info[line - 1];
  if (above && above.block === li.block && li.block >= 0 && above.cells.length) {
    const end = above.cells.at(-1).b;
    return { text: splice(s, end, a), cur: end };
  }
  let p = line - 1;
  while (p >= 0 && !m.info[p].cells.length) p--;
  if (p < 0) return null;
  const prev = m.info[p];
  if (JOINABLE.has(prev.kind) && JOINABLE.has(li.kind)) {
    const end = prev.cells.at(-1).b;
    return { text: splice(s, end, a), cur: end };
  }
  if (li.kind === "blank") {
    // An empty line under a table, code or a rule: drop it, stay on the line above.
    return { text: splice(s, lineEnd(m, p), lineEnd(m, line)), cur: prev.cells.length ? prev.cells.at(-1).ins : m.starts[p] };
  }
  return null;
}

// Delete in Insert, x in Normal: the character at `off`.
export function deleteChar(m, off) {
  const s = m.text;
  const { cell } = where(m, off);
  if (!cell || !cell.stops.includes(off)) return null;
  const a = escapeOf(s, cell, off);
  const t = tidy(splice(s, a, off + charLen(s, off)), a);
  return { text: t.text, cur: t.p };
}

// Where a character's deletion starts: at its escaping backslash, if it has one (`\#`).
function escapeOf(s, cell, off) {
  return off > cell.a && s[off - 1] === "\\" && !cell.stops.includes(off - 1) ? off - 1 : off;
}

// An empty paragraph after line `i` (or before line `i` with `above`), with
// blank lines around it so it doesn't join its neighbours. `body` goes in it.
function paragraphAt(m, i, above, body = "") {
  const s = m.text;
  if (above) {
    const at = m.starts[i];
    const pre = i > 0 && !blank(m.lines[i - 1]) ? "\n" : "";
    return { text: splice(s, at, at, pre + body + "\n\n"), cur: at + pre.length };
  }
  const at = lineEnd(m, i);
  const post = i + 1 < m.lines.length && !blank(m.lines[i + 1]) ? "\n" : "";
  return { text: splice(s, at, at, "\n\n" + body + post), cur: at + 2 };
}

const emptyRow = (n) => "|" + "   |".repeat(n);
const rowIns = (lineStart, ci) => lineStart + 2 + 4 * ci;

// The list item a line belongs to: its line index, or -1.
function itemLine(m, line) {
  const b = m.info[line].block;
  for (let i = line; i >= 0 && m.info[i].block === b; i--) if (m.info[i].item) return i;
  return -1;
}

function nextMarker(marker) {
  const n = /^(\d+)([.)])$/.exec(marker);
  return n ? `${Number(n[1]) + 1}${n[2]}` : marker;
}

function itemPrefix(m, line, next = true) {
  const li = m.info[line];
  const it = li.item;
  return it.indent + (next ? nextMarker(it.marker) : it.marker) + " " + (li.task ? "[ ] " : "");
}

// Enter in Insert.
export function enter(m, caret) {
  const s = m.text;
  const { line, li, cell, ci } = where(m, caret);
  const st = m.starts[line], end = lineEnd(m, line);
  switch (li.kind) {
    case "code": {
      const ws = /^[ \t]*/.exec(m.lines[line])[0];
      return { text: splice(s, caret, caret, "\n" + ws), cur: caret + 1 + ws.length };
    }
    case "front":
    case "html":
    case "ref":
      return { text: splice(s, caret, caret, "\n"), cur: caret + 1 };
    case "table": {
      const b = m.blocks[li.block];
      const next = line === b.from ? line + 2 : line + 1;
      if (next < b.to) {
        const nl = m.info[next];
        const c = nl.cells[Math.min(ci, nl.cells.length - 1)];
        return { text: s, cur: c.stops[0] ?? c.ins };
      }
      const n = li.cells.length;
      return { text: splice(s, end, end, "\n" + emptyRow(n)), cur: rowIns(end + 1, Math.min(ci, n - 1)) };
    }
    case "hr":
      return paragraphAt(m, line, false);
    case "blank":
      return null;
    case "list": {
      const il = itemLine(m, line);
      if (il < 0) break;
      if (il === line && !cell.stops.length) {
        const it = li.item;
        if (it.indent.length) {
          const cut = Math.min(it.indent.length, /^\d/.test(it.marker) ? it.marker.length + 1 : 2);
          return { text: splice(s, st, st + cut), cur: caret - cut };
        }
        const post = line + 1 < m.lines.length && !blank(m.lines[line + 1]) ? "\n" : "";
        const pre = line > 0 && !blank(m.lines[line - 1]) ? "\n" : "";
        return { text: splice(s, st, end, pre + post), cur: st + pre.length };
      }
      const prefix = itemPrefix(m, il);
      let a = caret, z = caret;
      while (a > cell.a && /[ \t]/.test(s[a - 1])) a--;
      while (z < end && /[ \t]/.test(s[z])) z++;
      return { text: splice(s, a, z, "\n" + prefix), cur: a + 1 + prefix.length };
    }
    case "quote": {
      if (!cell.stops.length) {
        const post = line + 1 < m.lines.length && !blank(m.lines[line + 1]) ? "\n" : "";
        return { text: splice(s, st, end, "\n" + post), cur: st + 1 };
      }
      const q = li.quote.trimEnd() + " ";
      return { text: splice(s, caret, caret, "\n" + q), cur: caret + 1 + q.length };
    }
  }
  // A paragraph or heading: what follows the caret becomes a paragraph of its own.
  const b = m.blocks[li.block];
  const tailEnd = li.kind === "heading" ? cell.b : b.end;
  const rest = s.slice(caret, tailEnd);
  if (!rest.trim()) {
    return paragraphAt(m, b.to - 1, false);
  }
  if (li.kind === "heading") {
    const body = rest.trim();
    let a = caret;
    while (a > cell.a && /[ \t]/.test(s[a - 1])) a--;
    const m2 = parse(splice(s, a, cell.b));
    const r = paragraphAt(m2, b.setext ? b.to - 1 : line, false, body);
    return { text: r.text, cur: r.cur };
  }
  let a = caret, z = caret;
  while (a > 0 && /[ \t\n]/.test(s[a - 1]) && a > b.start) a--;
  while (z < tailEnd && /[ \t\n]/.test(s[z])) z++;
  return { text: splice(s, a, z, "\n\n"), cur: a + 2 };
}

// Shift-Enter in Insert: a line break inside the paragraph, item or quote.
export function softBreak(m, caret) {
  const { line, li } = where(m, caret);
  if (li.kind === "code" || li.kind === "front" || li.kind === "html" || li.kind === "ref") return enter(m, caret);
  let cont = "";
  if (li.kind === "list") {
    const il = itemLine(m, line);
    if (il >= 0) cont = " ".repeat(m.info[il].cells[0].a - m.starts[il] - (m.info[il].task ? 4 : 0));
  } else if (li.kind === "quote") cont = li.quote.trimEnd() + " ";
  else if (li.kind !== "para") return null;
  return { text: splice(m.text, caret, caret, "\n" + cont), cur: caret + 1 + cont.length };
}

// Tab / Shift-Tab in Insert: the next or previous cell (a new row past the
// last), or a list item one level in or out.
export function tab(m, caret, back) {
  const s = m.text;
  const { line, li, ci } = where(m, caret);
  if (li.kind === "table") {
    const b = m.blocks[li.block];
    const rows = [];
    for (let i = b.from; i < b.to; i++) if (m.info[i].cells.length) rows.push(i);
    const r = rows.indexOf(line);
    const flat = rows.flatMap((ln) => m.info[ln].cells.map((c) => c));
    const at = rows.slice(0, r).reduce((n, ln) => n + m.info[ln].cells.length, 0) + ci;
    const to = at + (back ? -1 : 1);
    if (to < 0) return { text: s, cur: caret };
    if (to >= flat.length) {
      const end = lineEnd(m, b.to - 1);
      return { text: splice(s, end, end, "\n" + emptyRow(li.cells.length)), cur: rowIns(end + 1, 0) };
    }
    const c = flat[to];
    return { text: s, cur: c.stops[0] ?? c.ins };
  }
  if (li.kind === "list") return indentLines(m, line, line, back ? -1 : 1, caret);
  if (li.kind === "code") return { text: splice(s, caret, caret, "  "), cur: caret + 2 };
  return null;
}

// ---- normal-mode edits ------------------------------------------------------------

// o / O: a new line below / above, of the same kind (a row, an item, a quote line, a paragraph).
export function openLine(m, line, below) {
  const s = m.text;
  const li = m.info[line];
  const st = m.starts[line], end = lineEnd(m, line);
  switch (li.kind) {
    case "table": {
      const b = m.blocks[li.block];
      const n = li.cells.length;
      if (!below && line === b.from) return null;
      const after = line === b.from ? b.from + 1 : line;
      if (below) {
        const e = lineEnd(m, after);
        return { text: splice(s, e, e, "\n" + emptyRow(n)), cur: rowIns(e + 1, 0) };
      }
      return { text: splice(s, st, st, emptyRow(n) + "\n"), cur: rowIns(st, 0) };
    }
    case "list": {
      const il = itemLine(m, line);
      if (il < 0) break;
      const prefix = itemPrefix(m, il, below);
      if (below) return { text: splice(s, end, end, "\n" + prefix), cur: end + 1 + prefix.length };
      const ist = m.starts[il];
      return { text: splice(s, ist, ist, prefix + "\n"), cur: ist + prefix.length };
    }
    case "quote": {
      const q = (li.quote || "> ").trimEnd() + " ";
      if (below) return { text: splice(s, end, end, "\n" + q), cur: end + 1 + q.length };
      return { text: splice(s, st, st, q + "\n"), cur: st + q.length };
    }
    case "code":
    case "front":
    case "html":
    case "ref": {
      const ws = li.kind === "code" ? /^[ \t]*/.exec(m.lines[line])[0] : "";
      if (below) return { text: splice(s, end, end, "\n" + ws), cur: end + 1 + ws.length };
      return { text: splice(s, st, st, ws + "\n"), cur: st + ws.length };
    }
    case "blank":
      return { text: s, cur: st };
  }
  const b = m.blocks[li.block];
  return below ? paragraphAt(m, b.to - 1, false) : paragraphAt(m, b.from, true);
}

// The lines dd / V-d / yy take for lines l1..l2: a block whose every line
// is taken goes whole (fences, a table's delimiter row, an underline), as does
// a table whose header row is taken, with one blank line beside it.
export function lineSpan(m, l1, l2) {
  let x = l1, y = l2, whole = true;
  for (let i = l1; i <= l2; i++) {
    const li = m.info[i];
    if (li.block < 0) continue;
    const b = m.blocks[li.block];
    const navs = [];
    for (let k = b.from; k < b.to; k++) if (m.info[k].nav && m.info[k].cells.length) navs.push(k);
    const all = navs.every((k) => k >= l1 && k <= l2) || (b.kind === "table" && i === b.from) || b.kind === "hr";
    if (all) { x = Math.min(x, b.from); y = Math.max(y, b.to - 1); }
    else whole = false;
  }
  if (whole) {
    if (y + 1 < m.lines.length && blank(m.lines[y + 1])) y++;
    else if (x > 0 && blank(m.lines[x - 1])) x--;
  }
  return { x, y, whole };
}

// dd and friends: removes lines l1..l2 (see lineSpan). `removed`: the source lines, for p.
export function deleteLines(m, l1, l2) {
  const { x, y, whole } = lineSpan(m, l1, l2);
  const s = m.text;
  const removed = m.lines.slice(x, y + 1);
  let a = m.starts[x], z = lineEnd(m, y);
  if (y + 1 < m.lines.length) z += 1;
  else if (x > 0) a -= 1;
  const text = splice(s, a, z);
  return { text, cur: Math.min(a === m.starts[x] ? a : a + 1, text.length), line: x, removed: { lines: trimBlank(removed), block: whole } };
}

function trimBlank(lines) {
  let a = 0, b = lines.length;
  while (a < b && blank(lines[a])) a++;
  while (b > a && blank(lines[b - 1])) b--;
  return lines.slice(a, b);
}

export function yankLines(m, l1, l2) {
  const { x, y, whole } = lineSpan(m, l1, l2);
  return { lines: trimBlank(m.lines.slice(x, y + 1)), block: whole };
}

// p / P of lines: after the line (or before it); whole blocks go after the
// block with blank lines around them.
export function putLines(m, line, reg, before) {
  const s = m.text;
  const body = reg.lines.join("\n");
  const li = m.info[line];
  if (reg.block && li.block >= 0) {
    const b = m.blocks[li.block];
    return paragraphAt(m, before ? b.from : b.to - 1, before, body);
  }
  if (before) {
    const st = m.starts[line];
    return { text: splice(s, st, st, body + "\n"), cur: st };
  }
  const end = lineEnd(m, line);
  return { text: splice(s, end, end, "\n" + body), cur: end + 1 };
}

// Deletes the visible characters at positions a..b (inclusive), leaving the
// markup alone. Across lines it joins the first and last when both are
// prose; table cells are only emptied.
export function deleteRange(m, a, b) {
  const s = m.text;
  const la = lineOf(m, a), lb = lineOf(m, b);
  const cuts = [];
  for (let i = la; i <= lb; i++) {
    for (const c of m.info[i].cells) for (const o of c.stops) if (o >= a && o <= b) cuts.push([o, o + charLen(s, o)]);
  }
  const A = m.info[la], B = m.info[lb];
  if (la !== lb && A.cells.length && B.cells.length) {
    const prose = JOINABLE.has(A.kind) && JOINABLE.has(B.kind) && !A.cells.some((_, k) => k > 0) && B.cells.length === 1;
    const code = A.kind === "code" && B.kind === "code" && A.block === B.block;
    if (prose || code) {
      const from = A.cells.at(-1).b, to = B.cells[0].a;
      const kept = cuts.filter(([x, y]) => y <= from || x >= to);
      cuts.length = 0;
      cuts.push(...kept, [from, to]);
    }
  }
  if (!cuts.length) return null;
  cuts.sort((x, y) => x[0] - y[0]);
  const merged = [];
  for (const c of cuts) {
    const last = merged.at(-1);
    if (last && c[0] <= last[1]) last[1] = Math.max(last[1], c[1]);
    else merged.push([...c]);
  }
  let text = s;
  for (let k = merged.length - 1; k >= 0; k--) text = splice(text, merged[k][0], merged[k][1]);
  const t = tidy(text, merged[0][0]);
  return { text: t.text, cur: t.p };
}

// r: the character at `off` replaced.
export function replaceChar(m, off, ch) {
  const { li, cell } = where(m, off);
  if (!cell || !cell.stops.includes(off)) return null;
  if (li.kind === "table") ch = escapeCell(ch);
  return { text: splice(m.text, off, off + charLen(m.text, off), ch), cur: off };
}

// p / P of characters: after the cursor's character (or before it).
export function putChars(m, off, str, before) {
  const { li, cell } = where(m, off);
  if (li.kind === "table") str = escapeCell(str);
  let at = off;
  if (cell && cell.stops.length && !before && cell.stops.includes(off)) at = off + charLen(m.text, off);
  else if (cell && !cell.stops.length) at = cell.ins;
  return { text: splice(m.text, at, at, str), cur: at + Math.max(0, str.length - 1) };
}

// J: the next line joined onto this one with a space.
export function joinLines(m, line) {
  const s = m.text;
  const li = m.info[line];
  let n = line + 1;
  while (n < m.lines.length && !m.info[n].cells.length) n++;
  if (n >= m.lines.length || !li.cells.length) return null;
  const nx = m.info[n];
  const same = li.block === nx.block;
  const ok = (JOINABLE.has(li.kind) && JOINABLE.has(nx.kind) && li.kind !== "table") || (same && li.kind === "code");
  if (!ok || li.kind === "table" || nx.kind === "table") return null;
  const from = li.cells.at(-1).b;
  const to = nx.cells[0].stops[0] ?? nx.cells[0].a;
  const gap = from > m.starts[line] && nx.cells[0].stops.length ? " " : "";
  return { text: splice(s, from, to, gap), cur: from };
}

// >> / <<: list items in lines l1..l2 one level in or out. `keep`: an offset to carry along.
export function indentLines(m, l1, l2, dir, keep = null) {
  const edits = [];
  for (let i = l1; i <= l2; i++) {
    const li = m.info[i];
    if (li.kind !== "list" || blank(m.lines[i])) continue;
    const il = itemLine(m, i);
    const marker = il >= 0 ? m.info[il].item.marker : "-";
    const unit = /^\d/.test(marker) ? marker.length + 1 : 2;
    const ws = /^[ \t]*/.exec(m.lines[i])[0].length;
    if (dir > 0) edits.push([m.starts[i], m.starts[i], " ".repeat(unit)]);
    else if (ws) edits.push([m.starts[i], m.starts[i] + Math.min(ws, unit), ""]);
  }
  if (!edits.length) return null;
  let text = m.text, cur = keep ?? edits[0][0];
  for (let k = edits.length - 1; k >= 0; k--) {
    const [x, y, r] = edits[k];
    text = splice(text, x, y, r);
    if (cur >= x) cur = Math.max(x, cur + r.length - (y - x));
  }
  return { text, cur };
}

// ---- tables --------------------------------------------------------------------

const width = (str) => [...str].length;

// The table of block `bi` with its pipes padded to the column widths. `cur`
// (an offset in it) is kept on the same character of the same cell.
export function formatTable(m, bi, cur) {
  const b = m.blocks[bi];
  if (!b || b.kind !== "table") return null;
  const rows = [];
  for (let i = b.from; i < b.to; i++) {
    const l = m.lines[i];
    rows.push(cellSpans(l).map(([x, y]) => ({ raw: l.slice(x, y), x, y })));
  }
  const n = rows[0].length;
  const delim = rows[1].map((c) => c.raw.trim());
  const align = delim.map((d) => (d.startsWith(":") && d.endsWith(":") ? "c" : d.endsWith(":") ? "r" : d.startsWith(":") ? "l" : ""));
  const widths = new Array(n).fill(3);
  rows.forEach((r, k) => {
    if (k === 1) return;
    for (let c = 0; c < n; c++) widths[c] = Math.max(widths[c], width((r[c]?.raw ?? "").trim()));
  });
  let curRow = -1, curCell = -1, curDelta = 0;
  if (cur != null) {
    const line = lineOf(m, cur);
    if (line >= b.from && line < b.to && line !== b.from + 1) {
      curRow = line - b.from;
      const rel = cur - m.starts[line];
      const cells = rows[curRow];
      curCell = cells.findIndex((c) => rel >= c.x && rel <= c.y);
      if (curCell < 0) curCell = rel < cells[0].x ? 0 : cells.length - 1;
      const c = cells[curCell];
      const lead = c.raw.length - c.raw.trimStart().length;
      curDelta = rel - (c.x + lead);
    }
  }
  const out = [];
  let newCur = null;
  rows.forEach((r, k) => {
    let line = "|";
    for (let c = 0; c < n; c++) {
      if (k === 1) {
        const a = align[c] ?? "";
        const w = widths[c];
        line += " " + (a === "l" || a === "c" ? ":" : "-") + "-".repeat(Math.max(1, w - 2)) + (a === "r" || a === "c" ? ":" : "-") + " |";
        continue;
      }
      const txt = (r[c]?.raw ?? "").trim();
      const start = line.length + 1;
      if (k === curRow && c === curCell) newCur = { k, at: start + Math.max(0, Math.min(curDelta, txt.length)) };
      line += " " + txt + " ".repeat(widths[c] - width(txt)) + " |";
    }
    out.push(line);
  });
  const body = out.join("\n");
  const text = splice(m.text, b.start, b.end, body);
  let cursor = cur;
  if (newCur) {
    const before = out.slice(0, newCur.k).reduce((acc, l) => acc + l.length + 1, 0);
    cursor = b.start + before + newCur.at;
  } else if (cur != null && cur > b.end) cursor = cur + body.length - (b.end - b.start);
  return { text, cur: cursor };
}

// Whether `line` is a table row (for a format on leaving Insert).
export function tableOf(m, line) {
  const li = m.info[line];
  return li && li.kind === "table" ? li.block : -1;
}

// The caret's place after Esc: one character left, as in vim.
export function leaveInsert(m, caret) {
  const { line, cell } = where(m, caret);
  if (!cell) return m.info[line].ins;
  const before = cell.stops.filter((o) => o < caret).at(-1);
  if (before !== undefined) return before;
  return cell.stops[0] ?? cell.ins;
}

// Where Insert's caret may go on a line: the carets of each cell in order.
export function lineCarets(m, line) {
  const li = m.info[line];
  if (!li.cells.length) return [li.ins];
  return li.cells.flatMap((c) => carets(m, c));
}

export { positions, isDelimRow };
