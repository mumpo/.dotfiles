// Turning a line into another kind of block, as Notion does: typed markup at
// the start of a line ("# " "- " "1. " "[] " "> " "``` " "--- "), and the
// "/" menu. While the markup is being typed it stays literal (escaped, so
// "#" doesn't become an empty heading before the space); the space turns it
// into the block. Each change takes a model (blocks.js) and returns
// {text, cur} or null. No host calls, so `node --test` covers it.

import { lineOf, parse } from "./blocks.js";

const splice = (s, a, b, r = "") => s.slice(0, a) + r + s.slice(b);
const lineEnd = (m, i) => m.starts[i] + m.lines[i].length;
const blankLine = (m, i) => i >= 0 && i < m.lines.length && !m.lines[i].trim();

// What the "/" menu offers, in order.
export const BLOCKS = [
  { kind: "text", label: "Text", hint: "", words: "paragraph plain" },
  { kind: "h1", label: "Heading 1", hint: "#", words: "title h1" },
  { kind: "h2", label: "Heading 2", hint: "##", words: "subtitle h2" },
  { kind: "h3", label: "Heading 3", hint: "###", words: "h3" },
  { kind: "bullet", label: "Bulleted list", hint: "-", words: "ul unordered bullet" },
  { kind: "number", label: "Numbered list", hint: "1.", words: "ol ordered number" },
  { kind: "todo", label: "To-do list", hint: "[]", words: "task checkbox check" },
  { kind: "quote", label: "Quote", hint: ">", words: "blockquote citation" },
  { kind: "code", label: "Code", hint: "```", words: "snippet pre fence" },
  { kind: "divider", label: "Divider", hint: "---", words: "hr rule line separator" },
  { kind: "table", label: "Table", hint: "", words: "grid columns rows" },
];

// The blocks matching what was typed after "/": by label first, then by word.
export function blockMatches(query) {
  const q = query.trim().toLowerCase();
  if (!q) return BLOCKS;
  const starts = BLOCKS.filter((b) => b.label.toLowerCase().startsWith(q) || b.kind.startsWith(q));
  const rest = BLOCKS.filter((b) => !starts.includes(b) && (b.label.toLowerCase().includes(q) || b.words.split(" ").some((w) => w.startsWith(q))));
  return [...starts, ...rest];
}

// Typed markup that becomes a block on the space after it.
const TRIGGERS = { "#": "h1", "##": "h2", "###": "h3", "-": "bullet", "*": "bullet", "+": "bullet", "[]": "todo", ">": "quote", "```": "code", "---": "divider" };
const NUMBER = /^(\d{1,9})\.$/;
const SPECIAL = new Set(["#", "-", "*", "+", ">", "`", "[", "]", "."]);

const literal = (line) => line.replace(/\\(.)/g, "$1");
const triggerOf = (lit) => TRIGGERS[lit] ?? (NUMBER.test(lit) ? "number" : null);
const partial = (lit) => Object.keys(TRIGGERS).some((t) => t.startsWith(lit)) || /^\d{1,9}\.?$/.test(lit);

// The line typing is on, if it's a plain paragraph line (or an empty one) and the caret is at its end.
function bareLine(m, caret) {
  const line = lineOf(m, caret);
  const li = m.info[line];
  if (li.kind !== "para" && li.kind !== "blank") return null;
  if (caret !== lineEnd(m, line)) return null;
  return line;
}

// `ch` typed at `caret`: escaped while the line is markup being typed, so it shows as typed.
export function typedMarkup(m, caret, ch) {
  if (!SPECIAL.has(ch)) return null;
  const line = bareLine(m, caret);
  if (line == null) return null;
  if (!partial(literal(m.lines[line]) + ch)) return null;
  return { text: splice(m.text, caret, caret, "\\" + ch), cur: caret + 2 };
}

// A space typed at `caret`: the markup the line holds becomes its block.
export function spaceMarkup(m, caret) {
  const line = bareLine(m, caret);
  if (line == null) return null;
  const lit = literal(m.lines[line]);
  const kind = triggerOf(lit);
  if (!kind) return null;
  const st = m.starts[line];
  const cleared = parse(splice(m.text, st, lineEnd(m, line)));
  return setBlock(cleared, line, kind, { marker: kind === "number" ? lit : null });
}

// The text a line holds, without its block markup (heading hashes, list
// marker and checkbox, quote marks). Null for lines that aren't text.
function bodyOf(m, line) {
  const li = m.info[line];
  if (li.kind === "code" || li.kind === "table" || li.kind === "front" || li.kind === "html" || li.kind === "ref") return null;
  if (li.kind === "blank" || !li.cells.length) return "";
  const cell = li.cells[0];
  const to = li.kind === "heading" ? cell.b : lineEnd(m, line);
  return m.text.slice(cell.a, to).replace(/[ \t]+$/, "");
}

const LISTS = new Set(["bullet", "number", "todo"]);

// Line `line` turned into a block of `kind`, keeping its text. Blank lines
// are added around it where a neighbour would otherwise run into it.
export function setBlock(m, line, kind, { marker = null } = {}) {
  const body = bodyOf(m, line);
  if (body == null) return null;
  const s = m.text;
  const st = m.starts[line], end = lineEnd(m, line);
  const inList = (i) => m.info[i]?.kind === "list" && !blankLine(m, i);
  const keepAbove = LISTS.has(kind) && inList(line - 1);
  const keepBelow = LISTS.has(kind) && inList(line + 1);
  const pre = line > 0 && !blankLine(m, line - 1) && !keepAbove ? "\n" : "";
  const post = line + 1 < m.lines.length && !blankLine(m, line + 1) && !keepBelow ? "\n" : "";
  const prefix = { text: "", h1: "# ", h2: "## ", h3: "### ", bullet: "- ", number: `${marker ?? "1."} `, todo: "- [ ] ", quote: "> " }[kind];
  if (prefix != null) {
    const out = pre + prefix + body + post;
    return { text: splice(s, st, end, out), cur: st + pre.length + prefix.length + body.length };
  }
  if (kind === "code") {
    const out = pre + "```\n" + body + "\n```" + post;
    return { text: splice(s, st, end, out), cur: st + pre.length + 4 + body.length };
  }
  if (kind === "divider") {
    // The rule goes where the line was (below its text, if it had any), and typing goes on under it.
    const above = body ? body + "\n\n" : "";
    const out = pre + above + "---\n" + post;
    const text = splice(s, st, end, out);
    return { text, cur: st + pre.length + above.length + 4 };
  }
  if (kind === "table") {
    const head = "| " + (body || " ") + " |   |";
    const out = pre + head + "\n|---|---|\n|   |   |" + post;
    return { text: splice(s, st, end, out), cur: st + pre.length + 2 + (body ? body.length : 0) };
  }
  return null;
}

// Whether "/" typed at `caret` opens the menu: at the start of a line's text, or after a space.
export function opensMenu(m, caret) {
  const line = lineOf(m, caret);
  const li = m.info[line];
  if (li.kind === "code" || li.kind === "front" || li.kind === "html" || li.kind === "ref" || li.kind === "table") return false;
  const before = m.text.slice(m.starts[line], caret);
  return !before.trim() || /\s$/.test(before) || /^(?:#{1,6}|[-*+]|\d{1,9}[.)]|>)(?:\s+\[[ xX]\])?\s*$/.test(before);
}

// The "/" menu's pick: the "/query" typed at [at, caret) goes, and its line becomes `kind`.
export function pickBlock(m, at, caret, kind) {
  const line = lineOf(m, at);
  const cut = parse(splice(m.text, at, caret));
  return setBlock(cut, line, kind);
}
