// A markdown source as the Markdown tab sees it: top-level blocks (each
// drawn by its own TextView), and per line the offsets the cursor may stand
// on (the visible characters; markup the renderer hides is skipped). Offsets
// are UTF-16 indices into the source, as TextView's ranges are. No host
// calls, so `node --test` covers it.

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}#{1,6}(?=[ \t]|$)/;
const ATX_PREFIX = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
export const BULLET = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const TASK = /^\[[ xX]\](?:[ \t]+|$)/;
const QUOTE = /^ {0,3}>/;
const QUOTE_PREFIX = /^(?: {0,3}> ?)+/;
const HTML = /^ {0,3}<(?:[a-zA-Z][\w-]*(?:[\s/>]|$)|\/[a-zA-Z]|!--)/;
const REF = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;
const INDENTED = /^(?: {4}|\t)/;
const PUNCT = /[!-/:-@[-`{-~]/;
const WS = /\s/;

export const blank = (l) => !l.trim();
const indent = (l) => /^[ \t]*/.exec(l)[0].replace(/\t/g, "    ").length;

// The pipes of a table row that split cells: not escaped, not in a code span.
export function pipes(line) {
  const at = [];
  let code = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "`") {
      let n = 1;
      while (line[i + n] === "`") n++;
      if (!code) code = n; else if (code === n) code = 0;
      i += n - 1;
      continue;
    }
    if (ch === "|" && !code) at.push(i);
  }
  return at;
}

// Cell spans [x, y) of a row, relative to the line, without the outer pipes.
export function cellSpans(line) {
  const p = pipes(line);
  const bounds = [-1, ...p, line.length];
  const spans = [];
  for (let k = 0; k + 1 < bounds.length; k++) spans.push([bounds[k] + 1, bounds[k + 1]]);
  if (spans.length > 1 && !line.slice(0, spans[0][1]).trim()) spans.shift();
  if (spans.length > 1 && !line.slice(spans.at(-1)[0]).trim()) spans.pop();
  return spans;
}

const DELIM_CELL = /^[ \t]*:?-+:?[ \t]*$/;
export function isDelimRow(line) {
  if (!line.includes("|") && !/^[ \t]*:?-+:?[ \t]*$/.test(line)) return false;
  const spans = cellSpans(line);
  return spans.length > 0 && spans.every(([x, y]) => DELIM_CELL.test(line.slice(x, y)));
}

function tableStart(lines, i) {
  const l = lines[i];
  if (!l.includes("|") || i + 1 >= lines.length || !isDelimRow(lines[i + 1])) return false;
  return cellSpans(l).length === cellSpans(lines[i + 1]).length;
}

// Whether a line ends a paragraph (starts a block of its own).
function interrupts(lines, j) {
  const l = lines[j];
  if (ATX.test(l) || FENCE.test(l) || HR.test(l) || QUOTE.test(l) || HTML.test(l)) return true;
  const b = BULLET.exec(l);
  if (b && l.slice(b[0].length).trim() && (/^[-*+]$/.test(b[2]) || /^1[.)]$/.test(b[2])) && indent(l) < 4) return true;
  return tableStart(lines, j);
}

function startsOther(l) {
  return ATX.test(l) || FENCE.test(l) || HR.test(l) || QUOTE.test(l);
}

// Blocks: {kind, from, to} over line indices (to exclusive). Kinds: front,
// code, heading, hr, table, quote, list, html, ref, para.
export function splitBlocks(lines) {
  const n = lines.length;
  const out = [];
  let i = 0;
  if (n > 1 && lines[0] === "---") {
    let j = 1;
    while (j < n && lines[j] !== "---" && lines[j] !== "...") j++;
    if (j < n) { out.push({ kind: "front", from: 0, to: j + 1 }); i = j + 1; }
  }
  while (i < n) {
    const l = lines[i];
    if (blank(l)) { i++; continue; }
    let m;
    if ((m = FENCE.exec(l)) && !(m[2][0] === "`" && m[3].includes("`"))) {
      const ch = m[2][0], len = m[2].length;
      const close = new RegExp(`^ {0,3}${ch === "`" ? "`" : "~"}{${len},}[ \\t]*$`);
      let j = i + 1;
      while (j < n && !close.test(lines[j])) j++;
      out.push({ kind: "code", fenced: true, closed: j < n, from: i, to: Math.min(n, j + 1), lang: m[3].trim().split(/\s/)[0] });
      i = Math.min(n, j + 1);
      continue;
    }
    if (ATX.test(l)) { out.push({ kind: "heading", from: i, to: i + 1 }); i++; continue; }
    if (HR.test(l)) { out.push({ kind: "hr", from: i, to: i + 1 }); i++; continue; }
    if (tableStart(lines, i)) {
      let j = i + 2;
      while (j < n && !blank(lines[j]) && lines[j].includes("|") && !startsOther(lines[j])) j++;
      out.push({ kind: "table", from: i, to: j });
      i = j;
      continue;
    }
    if (QUOTE.test(l)) {
      let j = i + 1;
      while (j < n && !blank(lines[j]) && (QUOTE.test(lines[j]) || !startsOther(lines[j]))) j++;
      out.push({ kind: "quote", from: i, to: j });
      i = j;
      continue;
    }
    if (BULLET.exec(l) && indent(l) < 4) {
      let j = i + 1;
      while (j < n) {
        const x = lines[j];
        if (blank(x)) {
          let k = j;
          while (k < n && blank(lines[k])) k++;
          if (k < n && (indent(lines[k]) >= 2 || (BULLET.test(lines[k]) && !HR.test(lines[k])))) { j = k; continue; }
          break;
        }
        if (HR.test(x) && indent(x) < 2) break;
        if (BULLET.test(x) || indent(x) >= 2) { j++; continue; }
        if (!blank(lines[j - 1]) && !startsOther(x)) { j++; continue; }
        break;
      }
      out.push({ kind: "list", from: i, to: j });
      i = j;
      continue;
    }
    if (HTML.test(l)) {
      let j = i + 1;
      while (j < n && !blank(lines[j])) j++;
      out.push({ kind: "html", from: i, to: j });
      i = j;
      continue;
    }
    if (REF.test(l)) {
      let j = i + 1;
      while (j < n && REF.test(lines[j])) j++;
      out.push({ kind: "ref", from: i, to: j });
      i = j;
      continue;
    }
    if (INDENTED.test(l)) {
      let j = i + 1;
      while (j < n) {
        if (INDENTED.test(lines[j])) { j++; continue; }
        if (blank(lines[j])) {
          let k = j;
          while (k < n && blank(lines[k])) k++;
          if (k < n && INDENTED.test(lines[k])) { j = k; continue; }
        }
        break;
      }
      out.push({ kind: "code", fenced: false, from: i, to: j });
      i = j;
      continue;
    }
    let j = i + 1, setext = false;
    while (j < n && !blank(lines[j])) {
      if (SETEXT.test(lines[j])) { setext = true; j++; break; }
      if (interrupts(lines, j)) break;
      j++;
    }
    out.push(setext ? { kind: "heading", setext: true, from: i, to: j } : { kind: "para", from: i, to: j });
    i = j;
  }
  return out;
}

// ---- inline: which offsets of [a, b) are drawn ------------------------------

function flank(s, start, end) {
  const before = start > 0 ? s[start - 1] : " ";
  const after = end < s.length ? s[end] : " ";
  const bw = WS.test(before), aw = WS.test(after);
  const bp = PUNCT.test(before), ap = PUNCT.test(after);
  const left = !aw && (!ap || bw || bp);
  const right = !bw && (!bp || aw || ap);
  return { left, right, bp, ap };
}

// The offsets in [a, b) the renderer draws: escapes, code-span ticks,
// emphasis runs, link brackets and destinations, autolink angles, entity
// tails and edge whitespace are hidden.
export function inlineStops(s, a, b) {
  const hidden = new Set();
  const code = [];
  const inCode = (k) => code.some(([x, y]) => k >= x && k < y);
  for (let i = a; i < b;) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < b && PUNCT.test(s[i + 1])) { hidden.add(i); i += 2; continue; }
    if (ch === "`") {
      let n = 1;
      while (i + n < b && s[i + n] === "`") n++;
      let j = i + n, found = -1;
      while (j < b) {
        if (s[j] === "`") {
          let m = 1;
          while (j + m < b && s[j + m] === "`") m++;
          if (m === n) { found = j; break; }
          j += m;
        } else j++;
      }
      if (found >= 0) {
        for (let k = 0; k < n; k++) { hidden.add(i + k); hidden.add(found + k); }
        code.push([i, found + n]);
        i = found + n;
        continue;
      }
      i += n;
      continue;
    }
    i++;
  }
  // Links and images: [text](dest), [text][ref], ![alt](src).
  const matchBracket = (i) => {
    let depth = 0;
    for (let k = i; k < b; k++) {
      if (s[k] === "\\") { k++; continue; }
      if (inCode(k)) continue;
      if (s[k] === "[") depth++;
      else if (s[k] === "]" && --depth === 0) return k;
    }
    return -1;
  };
  for (let i = a; i < b; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (inCode(i)) continue;
    if (s[i] === "<") {
      const m = /^<(?:[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/.exec(s.slice(i, b));
      if (m) { hidden.add(i); hidden.add(i + m[0].length - 1); i += m[0].length - 1; }
      continue;
    }
    if (s[i] === "&") {
      const m = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});/.exec(s.slice(i, b));
      if (m) { for (let k = 1; k < m[0].length; k++) hidden.add(i + k); i += m[0].length - 1; }
      continue;
    }
    if (s[i] !== "[") continue;
    const close = matchBracket(i);
    if (close < 0) continue;
    const img = i > a && s[i - 1] === "!" && !hidden.has(i - 1);
    let end = -1;
    if (s[close + 1] === "(") {
      let depth = 0;
      for (let k = close + 1; k < b; k++) {
        if (s[k] === "\\") { k++; continue; }
        if (s[k] === "(") depth++;
        else if (s[k] === ")" && --depth === 0) { end = k + 1; break; }
      }
    } else if (s[close + 1] === "[") {
      const k = s.indexOf("]", close + 2);
      if (k >= 0 && k < b) end = k + 1;
    }
    if (end < 0) continue;
    hidden.add(i);
    if (img) hidden.add(i - 1);
    for (let k = close; k < end; k++) hidden.add(k);
  }
  // Emphasis and strikethrough: delimiter runs matched opener to closer.
  const runs = [];
  for (let i = a; i < b;) {
    const ch = s[i];
    if ((ch === "*" || ch === "_" || ch === "~") && !hidden.has(i) && !inCode(i) && (i === a || s[i - 1] !== "\\")) {
      let n = 1;
      while (i + n < b && s[i + n] === ch) n++;
      const { left, right, bp, ap } = flank(s, i, i + n);
      let open = left, close = right;
      if (ch === "_") { open = left && (!right || bp); close = right && (!left || ap); }
      if (ch === "~" && n > 2) { open = close = false; }
      runs.push({ ch, at: i, n, left: n, open, close });
      i += n;
      continue;
    }
    i++;
  }
  const stack = [];
  for (const r of runs) {
    if (r.close) {
      for (let k = stack.length - 1; k >= 0 && r.left > 0; k--) {
        const o = stack[k];
        if (o.ch !== r.ch || o.left === 0) continue;
        if (r.ch === "~" && o.n !== r.n) continue;
        const use = r.ch === "~" ? r.n : o.left >= 2 && r.left >= 2 ? 2 : 1;
        for (let q = 0; q < use; q++) { hidden.add(o.at + o.left - 1 - q); hidden.add(r.at + (r.n - r.left) + q); }
        o.left -= use;
        r.left -= use;
        stack.length = o.left ? k + 1 : k;
        k = stack.length;
      }
    }
    if (r.open && r.left > 0) stack.push(r);
  }
  // Edge whitespace and a trailing hard-break backslash.
  let x = a, y = b;
  while (x < y && /[ \t]/.test(s[x])) hidden.add(x++);
  while (y > x && /[ \t]/.test(s[y - 1])) hidden.add(--y);
  if (y > x && s[y - 1] === "\\" && !hidden.has(y - 1)) hidden.add(y - 1);
  const stops = [];
  for (let k = a; k < b; k++) {
    if (hidden.has(k)) continue;
    const c = s.charCodeAt(k);
    if (c >= 0xdc00 && c <= 0xdfff && k > a && s.charCodeAt(k - 1) >= 0xd800 && s.charCodeAt(k - 1) <= 0xdbff) continue;
    stops.push(k);
  }
  return stops;
}

const allStops = (s, a, b) => {
  const out = [];
  for (let k = a; k < b; k++) {
    const c = s.charCodeAt(k);
    if (c >= 0xdc00 && c <= 0xdfff && k > a) continue;
    out.push(k);
  }
  return out;
};

// ---- the model -------------------------------------------------------------

// Per line: {kind, block, cells: [{a, b, stops, ins}], nav, row?, item?}.
// `cells` is empty for lines the cursor never stands on (fences, a table's
// delimiter row, a setext underline, blanks between blocks); a table row has
// one per cell, every other line one. `ins` is where typing goes when the
// cell shows nothing. `nav`: j / k stop on it.
function lineInfo(s, lines, starts, blocks) {
  const info = lines.map((l, i) => ({ kind: "blank", block: -1, cells: [], nav: false, ins: starts[i] }));
  const cell = (a, b, stops) => ({ a, b, stops, ins: stops.length ? stops[0] : a });
  blocks.forEach((bl, bi) => {
    for (let i = bl.from; i < bl.to; i++) {
      const l = lines[i], st = starts[i], end = st + l.length;
      const li = { kind: bl.kind, block: bi, cells: [], nav: true, ins: st };
      info[i] = li;
      switch (bl.kind) {
        case "front":
        case "code": {
          const fenceLine = bl.kind === "front" ? i === bl.from || (i === bl.to - 1 && /^(---|\.\.\.)$/.test(l))
            : bl.fenced && (i === bl.from || (bl.closed && i === bl.to - 1));
          if (fenceLine) { li.nav = false; break; }
          const a = bl.kind === "code" && !bl.fenced ? st + (/^(?: {1,4}|\t)/.exec(l)?.[0].length ?? 0) : st;
          li.cells = [cell(Math.min(a, end), end, allStops(s, Math.min(a, end), end))];
          if (bl.kind === "code" && !bl.fenced && blank(l)) li.cells = [cell(end, end, [])];
          break;
        }
        case "heading": {
          if (bl.setext && i === bl.to - 1) { li.nav = false; break; }
          let a = st, b = end;
          if (!bl.setext) {
            a = st + ATX_PREFIX.exec(l)[0].length;
            const close = /(?:[ \t]+#+)?[ \t]*$/.exec(s.slice(a, b));
            b = a + close.index;
          }
          li.cells = [cell(a, b, inlineStops(s, a, b))];
          if (!li.cells[0].stops.length) li.cells[0].ins = b;
          break;
        }
        case "hr":
          li.cells = [];
          break;
        case "table": {
          if (i === bl.from + 1) { li.nav = false; break; }
          li.row = i === bl.from ? 0 : i - bl.from - 1;
          li.cells = cellSpans(l).map(([x, y]) => {
            let a = st + x, b = st + y;
            const stops = inlineStops(s, a, b);
            const c = cell(a, b, stops);
            if (!stops.length) c.ins = Math.min(b, a + (l[x] === " " ? 1 : 0));
            return c;
          });
          break;
        }
        case "list": {
          if (blank(l)) { li.nav = false; break; }
          const m = BULLET.exec(l);
          let a = st + /^[ \t]*/.exec(l)[0].length;
          if (m) {
            a = st + m[0].length;
            const t = TASK.exec(s.slice(a, end));
            if (t) { li.task = { at: a, checked: /x/i.test(t[0]) }; a += t[0].length; }
            li.item = { indent: m[1], marker: m[2], at: st + m[1].length };
          }
          li.cells = [cell(a, end, inlineStops(s, a, end))];
          if (!li.cells[0].stops.length) li.cells[0].ins = end;
          break;
        }
        case "quote": {
          const q = QUOTE_PREFIX.exec(l)?.[0] ?? "";
          let a = st + q.length;
          const rest = s.slice(a, end);
          const h = ATX_PREFIX.exec(rest) ?? BULLET.exec(rest);
          if (h) a += h[0].length;
          li.quote = q;
          li.cells = [cell(a, end, inlineStops(s, a, end))];
          if (!li.cells[0].stops.length) { li.cells[0].ins = end; li.nav = false; }
          break;
        }
        case "html":
        case "ref": {
          const a = st + /^[ \t]*/.exec(l)[0].length;
          li.cells = [cell(a, end, allStops(s, a, end))];
          break;
        }
        default: {
          const a = st + /^[ \t]*/.exec(l)[0].length;
          li.cells = [cell(a, end, inlineStops(s, a, end))];
          if (!li.cells[0].stops.length) { li.cells[0].ins = end; li.nav = false; }
        }
      }
      if (li.cells.length === 1 && !li.cells[0].stops.length) li.ins = li.cells[0].ins;
      else if (li.cells.length) li.ins = li.cells[0].ins;
    }
  });
  return info;
}

export function parse(text) {
  const lines = text.split("\n");
  const starts = new Array(lines.length);
  for (let i = 0, o = 0; i < lines.length; i++) { starts[i] = o; o += lines[i].length + 1; }
  const blocks = splitBlocks(lines);
  for (const b of blocks) {
    b.start = starts[b.from];
    b.end = starts[b.to - 1] + lines[b.to - 1].length;
  }
  const info = lineInfo(text, lines, starts, blocks);
  const refs = blocks.filter((b) => b.kind === "ref").map((b) => text.slice(b.start, b.end)).join("\n");
  return { text, lines, starts, blocks, info, refs };
}

// The line holding offset `off`.
export function lineOf(model, off) {
  const st = model.starts;
  let lo = 0, hi = st.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (st[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return lo;
}

export function charLen(s, off) {
  const c = s.charCodeAt(off);
  return c >= 0xd800 && c <= 0xdbff && off + 1 < s.length ? 2 : 1;
}

// ---- what a block's TextView gets ------------------------------------------

const DELIMS = /[*_~`]/;

// Where a glyph injected at `off` lands without splitting emphasis: before an
// opening delimiter run, after a closing one.
export function injectionPoint(s, off) {
  let l = off;
  while (l > 0 && DELIMS.test(s[l - 1])) l--;
  if (l < off) {
    const before = l > 0 ? s[l - 1] : " ";
    if (WS.test(before) || PUNCT.test(before) || l === 0 || s[l - 1] === "\n") {
      if (!(off < s.length && WS.test(s[off]))) return l;
    }
  }
  let r = off;
  while (r < s.length && DELIMS.test(s[r])) r++;
  if (r > off && (r === s.length || WS.test(s[r]) || PUNCT.test(s[r]))) return r;
  return off;
}

export const CARET = " ";
export const FILL = "⁠";

// The text a block's TextView renders, its source-to-render offset map, and
// `inject`: {at (source offset), glyph, empty} drawn into it (the caret).
export function renderBlock(model, bi, inject = null) {
  const b = model.blocks[bi];
  const s = model.text;
  let base = b.start, body = s.slice(b.start, b.end), prefix = "";
  if (b.kind === "front") {
    const closed = /^(---|\.\.\.)$/.test(model.lines[b.to - 1]) && b.to - b.from > 1;
    base = model.starts[b.from + 1] ?? b.end;
    const last = closed ? b.to - 2 : b.to - 1;
    const end = last >= b.from + 1 ? model.starts[last] + model.lines[last].length : base;
    body = s.slice(base, end);
    prefix = "```yaml\n";
    body += "\n```";
  } else if (b.kind === "ref") {
    // Definitions draw nothing on their own: shown as their source.
    prefix = "```\n";
    body += "\n```";
  }
  let text = prefix + body;
  const map = (o) => o - base + prefix.length;
  let at = -1, len = 0, caret = null;
  if (inject) {
    const point = inject.raw ? inject.at : injectionPoint(s, inject.at);
    at = map(point);
    if (at >= prefix.length && at <= text.length) {
      const fill = inject.empty ? FILL : "";
      text = text.slice(0, at) + fill + inject.glyph + text.slice(at);
      len = fill.length + inject.glyph.length;
      caret = [at + fill.length, at + len];
    } else at = -1;
  }
  if (model.refs && b.kind !== "code" && b.kind !== "front" && b.kind !== "ref" && body.includes("[")) text += "\n\n" + model.refs;
  const toRender = (o) => {
    const r = map(o);
    return at >= 0 && r >= at ? r + len : r;
  };
  const toSource = (r) => {
    let x = r;
    if (at >= 0 && x >= at) x = Math.max(at, x - len);
    return Math.max(b.start, Math.min(b.end, x - prefix.length + base));
  };
  return { text, toRender, toSource, caret };
}

// ---- tables ----------------------------------------------------------------
// A table is drawn a row at a time, each cell its own TextView, so every row
// is measured on its own (a table's TextView says nothing of where its rows
// are, and they wrap to very different heights).

// Roughly what a cell shows: links as their text, no emphasis marks.
const shown = (t) => t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\\(.)/g, "$1").replace(/[*_~]/g, "");

// About how wide `t` draws: code spans are monospace on a padded chip.
function widthOf(t, charW) {
  let w = 0;
  t.split(/(`[^`]+`)/).forEach((part, k) => {
    w += k % 2 ? (part.length - 2) * charW * 1.2 + 10 : part.replace(/`/g, "").length * charW;
  });
  return w;
}

// Column widths filling `width`, as a browser lays out an auto table at 100%:
// each column gets at least its longest word, the rest goes by how much it holds.
export function tableColumns(model, bi, width, { charW, pad }) {
  const b = model.blocks[bi];
  const n = model.info[b.from].cells.length;
  const want = new Array(n).fill(0), min = new Array(n).fill(0);
  for (let i = b.from; i < b.to; i++) {
    if (i === b.from + 1) continue;
    model.info[i].cells.slice(0, n).forEach((c, k) => {
      const t = shown(model.text.slice(c.a, c.b).trim());
      want[k] = Math.max(want[k], widthOf(t, charW) + 2 * pad);
      // A word must fit whatever its letters, so its width is taken generously; lines break
      // after a - or / before a letter (not in a date or a number).
      min[k] = Math.max(min[k], Math.max(0, ...t.split(/\s+|(?<=[-/])(?=[A-Za-z])/).map((w) => widthOf(w, charW) * 1.25 + charW)) + 2 * pad + 2);
    });
  }
  for (let k = 0; k < n; k++) {
    min[k] = Math.min(Math.max(min[k], 3 * charW + 2 * pad), width / 2);
    want[k] = Math.max(want[k], min[k]);
  }
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  const total = sum(want);
  if (total <= width) return want.map((w) => (w / total) * width);
  const room = width - sum(min);
  if (room <= 0) return min.map((w) => (w / sum(min)) * width);
  const extra = sum(want.map((w, k) => w - min[k]));
  return min.map((m, k) => m + (room * (want[k] - m)) / extra);
}

// About how tall a row draws in `cols`, before it's measured.
export function rowHeight(model, line, cols, { charW, pad, line: lineH, padY }) {
  let rows = 1;
  model.info[line].cells.slice(0, cols.length).forEach((c, k) => {
    const t = shown(model.text.slice(c.a, c.b).trim());
    rows = Math.max(rows, Math.ceil(widthOf(t, charW) / Math.max(charW, cols[k] - 2 * pad)));
  });
  return rows * lineH + 2 * padY + 1;
}

// A cell's text starts a block of its own when drawn alone (a list, a heading,
// a quote); a word joiner in front keeps it inline, as it is in the table.
const BLOCKISH = /^(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#|>|[-*_=]{3}|```|~~~)/;

// What a cell's TextView gets: its source [a, b) without the padding, as
// renderBlock gives a block's (offset maps, the caret).
export function renderCell(model, a, b, inject = null) {
  const s = model.text;
  let x = a, y = b;
  while (x < y && (s[x] === " " || s[x] === "\t")) x++;
  while (y > x && (s[y - 1] === " " || s[y - 1] === "\t")) y--;
  const body = s.slice(x, y);
  const prefix = BLOCKISH.test(body) ? FILL : "";
  let text = prefix + body;
  const map = (o) => Math.max(x, Math.min(y, o)) - x + prefix.length;
  let at = -1, len = 0, caret = null;
  if (inject) {
    at = map(inject.raw ? inject.at : injectionPoint(s, inject.at));
    const fill = inject.empty ? FILL : "";
    text = text.slice(0, at) + fill + inject.glyph + text.slice(at);
    len = fill.length + inject.glyph.length;
    caret = [at + fill.length, at + len];
  }
  if (model.refs && body.includes("[")) text += "\n\n" + model.refs;
  const toRender = (o) => {
    const r = map(o);
    return at >= 0 && r >= at ? r + len : r;
  };
  const toSource = (r) => {
    let z = r;
    if (at >= 0 && z >= at) z = Math.max(at, z - len);
    return Math.max(x, Math.min(y, z - prefix.length + x));
  };
  return { text, toRender, toSource, caret };
}
