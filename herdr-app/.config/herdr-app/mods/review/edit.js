// Text editing for the review's vim modes: a file as lines, the operations
// the keys need (each returns new lines, never changes the ones it's given)
// and the word motions. Positions are {line, idx}: 0-based, `idx` an index
// into the raw line (UTF-16 units). The cursor's column stays a display
// column (tabs expanded), so `rawIndex` / `displayCol` convert. No host
// calls, so `node --test` covers it.

const TAB = 4;

// A file's text as {lines, eol, finalNewline}; `toText` is its inverse.
export function fromText(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const finalNewline = text.endsWith("\n");
  const lines = text.split(/\r?\n/);
  if (finalNewline) lines.pop();
  if (!lines.length) lines.push("");
  return { lines, eol, finalNewline };
}

export function toText(buf) {
  return buf.lines.join(buf.eol) + (buf.finalNewline ? buf.eol : "");
}

// ---- columns ----------------------------------------------------------------

// A display column as an index into the raw line; a column inside a tab is
// the tab, one past the end is the line's length.
export function rawIndex(raw, col, tab = TAB) {
  let w = 0, idx = 0;
  for (const ch of raw) {
    const cw = ch === "\t" ? tab - (w % tab) : ch.length;
    if (w + cw > col) return idx;
    w += cw;
    idx += ch.length;
  }
  return raw.length;
}

// The display column where raw index `idx` starts.
export function displayCol(raw, idx, tab = TAB) {
  let w = 0, at = 0;
  for (const ch of raw) {
    if (at >= idx) break;
    w += ch === "\t" ? tab - (w % tab) : ch.length;
    at += ch.length;
  }
  return w;
}

export const leadingWs = (line) => /^[ \t]*/.exec(line)[0];

// What Tab types: a tab if the file indents with them, else its spaces per level.
export function indentUnit(lines) {
  let spaces = 0;
  for (const line of lines.slice(0, 400)) {
    if (line[0] === "\t") return "\t";
    const n = leadingWs(line).length;
    if (n > 0 && line.trim() && (!spaces || n < spaces)) spaces = n;
  }
  return " ".repeat(Math.max(2, Math.min(8, spaces || 2)));
}

// ---- motions (within a line; null when there's nowhere to go) ------------------

const cls = (ch) => (/\s/.test(ch) ? 0 : /\w/.test(ch) ? 1 : 2);

export function wordFwd(raw, i) {
  const n = raw.length;
  if (i >= n) return null;
  const c = cls(raw[i]);
  if (c) while (i < n && cls(raw[i]) === c) i++;
  while (i < n && cls(raw[i]) === 0) i++;
  return i < n ? i : null;
}

export function wordEnd(raw, i) {
  const n = raw.length;
  i++;
  while (i < n && cls(raw[i]) === 0) i++;
  if (i >= n) return null;
  const c = cls(raw[i]);
  while (i + 1 < n && cls(raw[i + 1]) === c) i++;
  return i;
}

export function wordBack(raw, i) {
  i--;
  while (i >= 0 && cls(raw[i]) === 0) i--;
  if (i < 0) return null;
  const c = cls(raw[i]);
  while (i > 0 && cls(raw[i - 1]) === c) i--;
  return i;
}

export function firstNonBlank(raw) {
  const i = raw.search(/\S/);
  return i < 0 ? Math.max(0, raw.length - 1) : i;
}

// ---- edits: (lines, ...) -> {lines, line, idx, ...} ---------------------------

const set = (lines, line, text) => {
  const out = lines.slice();
  out[line] = text;
  return out;
};

export function typeText(lines, line, idx, s) {
  const l = lines[line];
  return { lines: set(lines, line, l.slice(0, idx) + s + l.slice(idx)), line, idx: idx + s.length };
}

// Enter: splits the line, the new one starting with the same indentation.
export function newline(lines, line, idx) {
  const l = lines[line];
  const indent = leadingWs(l.slice(0, idx));
  const out = lines.slice();
  out.splice(line, 1, l.slice(0, idx), indent + l.slice(idx));
  return { lines: out, line: line + 1, idx: indent.length };
}

// Backspace: the character before, or at column 0 the join with the line above.
export function backspace(lines, line, idx) {
  const l = lines[line];
  if (idx > 0) {
    const w = idx > 1 && /[\ud800-\udbff]/.test(l[idx - 2]) ? 2 : 1;
    return { lines: set(lines, line, l.slice(0, idx - w) + l.slice(idx)), line, idx: idx - w };
  }
  if (line === 0) return null;
  const out = lines.slice();
  out.splice(line - 1, 2, lines[line - 1] + l);
  return { lines: out, line: line - 1, idx: lines[line - 1].length };
}

// o / O: an empty line (with the current line's indentation) below or above.
export function openLine(lines, line, below) {
  const indent = leadingWs(lines[line]);
  const at = below ? line + 1 : line;
  const out = lines.slice();
  out.splice(at, 0, indent);
  return { lines: out, line: at, idx: indent.length };
}

// Whole lines a..b (inclusive); the file keeps one empty line at least.
export function deleteLines(lines, a, b) {
  const out = lines.slice();
  const removed = out.splice(a, b - a + 1);
  if (!out.length) out.push("");
  return { lines: out, line: Math.min(a, out.length - 1), idx: 0, removed };
}

// Where a charwise range a..b (inclusive) ends, exclusive: a selected end of
// line takes the line break with it, unless it's the file's last line.
function stop(lines, b) {
  const len = lines[b.line].length;
  if (b.idx + 1 > len && b.line + 1 < lines.length) return { line: b.line + 1, end: 0 };
  return { line: b.line, end: Math.min(b.idx + 1, len) };
}

export function yankChars(lines, a, b) {
  const e = stop(lines, b);
  if (a.line === e.line) return lines[a.line].slice(a.idx, e.end);
  return [lines[a.line].slice(a.idx), ...lines.slice(a.line + 1, e.line), lines[e.line].slice(0, e.end)].join("\n");
}

export function deleteChars(lines, a, b) {
  const removed = yankChars(lines, a, b);
  const e = stop(lines, b);
  const joined = lines[a.line].slice(0, a.idx) + lines[e.line].slice(e.end);
  const out = [...lines.slice(0, a.line), joined, ...lines.slice(e.line + 1)];
  return { lines: out, line: a.line, idx: Math.min(a.idx, Math.max(0, joined.length - 1)), removed };
}

// p / P of whole lines: the cursor lands on the first one put.
export function putLines(lines, line, put, before) {
  const at = before ? line : line + 1;
  const out = lines.slice();
  out.splice(at, 0, ...put);
  return { lines: out, line: at, idx: 0 };
}

// p / P of characters (a text that may hold line breaks): after the
// cursor's character, or before it.
export function putChars(lines, line, idx, text, before) {
  const l = lines[line];
  const at = before || !l.length ? idx : Math.min(idx + 1, l.length);
  const left = l.slice(0, at), right = l.slice(at);
  const parts = text.split("\n");
  if (parts.length === 1) {
    return { lines: set(lines, line, left + text + right), line, idx: at + text.length - 1 };
  }
  const out = lines.slice();
  out.splice(line, 1, left + parts[0], ...parts.slice(1, -1), parts.at(-1) + right);
  return { lines: out, line, idx: at };
}

// A colored file version (per line, [text, color] spans) kept in step with
// an edit: lines the edit left alone keep their colors, the changed ones are
// plain until the file is colored again. `expand` is how a line is displayed.
export function realign(hl, lines, expand = (s) => s) {
  const text = (spans) => spans.map((s) => s[0]).join("");
  let head = 0;
  while (head < hl.length && head < lines.length && text(hl[head]) === expand(lines[head])) head++;
  let tail = 0;
  while (tail < hl.length - head && tail < lines.length - head && text(hl[hl.length - 1 - tail]) === expand(lines[lines.length - 1 - tail])) tail++;
  const changed = lines.slice(head, lines.length - tail).map((l) => [[expand(l), null]]);
  return [...hl.slice(0, head), ...changed, ...hl.slice(hl.length - tail)];
}
