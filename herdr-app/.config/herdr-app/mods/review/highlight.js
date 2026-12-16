// Syntax colors for a whole file version (its first 600 KB), by line: `bat` with the One Half
// Dark theme (the same hex values gitview's tokenizer uses, so
// github-theme.js maps them onto GitHub's palette), its ANSI parsed into
// [text, "#rrggbb" | null] spans. Null when bat isn't there or fails.

import { exec } from "herdr";

export const TAB = 4;
const MAX_BYTES = 512 * 1024;

export function expandTabs(text) {
  if (!text.includes("\t")) return text;
  let out = "";
  for (const ch of text) out += ch === "\t" ? " ".repeat(TAB - (out.length % TAB)) : ch;
  return out;
}

const hex2 = (n) => Number(n).toString(16).padStart(2, "0");

export function parseAnsi(out) {
  const lines = [];
  let line = [], fg = null;
  const push = (text) => {
    if (!text) return;
    const last = line.at(-1);
    if (last && last[1] === fg) last[0] += text;
    else line.push([text, fg]);
  };
  for (const part of out.split(/(\x1b\[[\d;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      const codes = part.slice(2, -1).split(";");
      if (codes[0] === "" || codes[0] === "0") fg = null;
      else if (codes[0] === "38" && codes[1] === "2") fg = `#${hex2(codes[2])}${hex2(codes[3])}${hex2(codes[4])}`;
      else if (codes[0] === "39") fg = null;
      continue;
    }
    const pieces = part.split("\n");
    pieces.forEach((piece, i) => {
      if (i > 0) { lines.push(line); line = []; }
      push(piece);
    });
  }
  if (line.length) lines.push(line);
  return lines;
}

// `source`: shell words that print the file on stdout ("git show <rev>:<path>"
// or "cat <path>"), run in `cwd` on `on`. `name` picks the syntax.
export async function highlight({ cwd, on, show, name, size }) {
  if (size > MAX_BYTES) return null;
  try {
    // The app's PATH can miss Homebrew's folders.
    const script = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"; "$@" | head -c 600000 | COLORTERM=truecolor bat --color=always --style=plain --paging=never --wrap=never --italic-text=never --tabs=4 --theme=OneHalfDark --file-name "$BAT_NAME"';
    const r = await exec("/usr/bin/env", [`BAT_NAME=${name}`, "sh", "-c", script, "sh", ...show], { cwd, on, timeout: 20000 });
    if (r.code !== 0) return null;
    return parseAnsi(r.stdout);
  } catch {
    return null;
  }
}
