// `/` search over the shown diff lines, as in nvim: a pattern in Vim's
// default ("magic") syntax, case-sensitive unless it has `\c`; matches in
// page order, n / N to the next / previous one from the cursor, wrapping.
// No host calls, so `node --test` covers it.

// Vim's magic pattern as a RegExp: `\+ \? \= \| \( \) \{` are operators and
// their bare forms literal, `\< \>` word edges, `\c` / `\C` the case, `\v`
// very magic (JS syntax as is). Null for an empty or broken pattern.
export function compile(pattern) {
  if (!pattern) return null;
  let src = "", ignore = false, very = false;
  for (let k = 0; k < pattern.length; k++) {
    const c = pattern[k];
    if (c === "\\" && k + 1 < pattern.length) {
      const d = pattern[++k];
      if (d === "c") ignore = true;
      else if (d === "C") ignore = false;
      else if (d === "v") very = true;
      else if (d === "V" || d === "m" || d === "M") very = false;
      else if (d === "<" || d === ">") src += "\\b";
      else if (very) src += "\\" + d;
      else if (d === "=") src += "?";
      else if ("+?|(){}".includes(d)) src += d;
      else src += "\\" + d;
    } else if (very) {
      src += c === "<" || c === ">" ? "\\b" : c === "=" ? "?" : c;
    } else if ("+?|(){}/".includes(c)) {
      src += "\\" + c;
    } else src += c;
  }
  if (!src) return null;
  try {
    return new RegExp(src, ignore ? "gi" : "g");
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"), "g");
  }
}

// Where `re` matches in `text`: [{col, len}], empty matches left out.
export function findIn(re, text) {
  const out = [];
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)); ) {
    if (m[0].length) out.push({ col: m.index, len: m[0].length });
    else re.lastIndex++;
    if (re.lastIndex > text.length) break;
  }
  return out;
}

const ORDER = { old: 0, new: 1 };

// Every match on the page's line items, in order: [{i, side, col, len}].
// `text(row)` gives a row's text as drawn (tabs expanded).
export function matchItems(items, re, text) {
  const out = [];
  const add = (it, row, side) => {
    if (!row) return;
    for (const m of findIn(re, text(row))) out.push({ i: it.i, side, col: m.col, len: m.len });
  };
  for (const it of items) {
    if (it.kind === "pair") { add(it, it.l, "old"); add(it, it.r, "new"); }
    else if (it.kind === "line") add(it, it.row, it.row.k === "del" ? "old" : "new");
  }
  return out;
}

const before = (a, b) => a.i - b.i || ORDER[a.side] - ORDER[b.side] || a.col - b.col;

// The match after (dir 1) or before (-1) `at` {i, side, col}, wrapping at
// the page's ends: {match, index, wrapped}, or null with no matches.
export function nextMatch(matches, at, dir) {
  if (!matches.length) return null;
  const pos = { i: at.i, side: at.side ?? "old", col: at.col };
  if (dir > 0) {
    const k = matches.findIndex((m) => before(m, pos) > 0);
    return k >= 0 ? { match: matches[k], index: k, wrapped: false } : { match: matches[0], index: 0, wrapped: true };
  }
  let k = -1;
  for (let j = matches.length - 1; j >= 0; j--) if (before(matches[j], pos) < 0) { k = j; break; }
  return k >= 0 ? { match: matches[k], index: k, wrapped: false } : { match: matches.at(-1), index: matches.length - 1, wrapped: true };
}

// The spans cut at the matches' edges, each [text, fg, mark] with mark
// "match", "current" (the one under the caret column) or null.
export function markSpans(spans, marks, caret = null) {
  if (!marks?.length) return spans;
  const cuts = new Set();
  for (const m of marks) { cuts.add(m.col); cuts.add(m.col + m.len); }
  const markAt = (k) => {
    const m = marks.find((x) => k >= x.col && k < x.col + x.len);
    if (!m) return null;
    return caret != null && caret >= m.col && caret < m.col + m.len ? "current" : "match";
  };
  const out = [];
  let at = 0;
  for (const [text, fg] of spans) {
    let from = 0;
    for (let k = 1; k <= text.length; k++) {
      if (k < text.length && !cuts.has(at + k)) continue;
      out.push([text.slice(from, k), fg, markAt(at + from)]);
      from = k;
    }
    at += text.length;
  }
  return out;
}
