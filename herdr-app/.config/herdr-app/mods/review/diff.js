// Git's output in, plain data out: the changed-file list (`--numstat -z`),
// one file's unified patch as hunks of rows, side-by-side pairing, the
// context between hunks, and a fingerprint for "Viewed". No host calls, so
// `node --test` covers it.

// `git diff --numstat -z [-M]`: "add\tdel\tpath\0", or for a rename
// "add\tdel\t\0old\0new\0". Binary files count "-".
export function parseNumstat(out) {
  const parts = out.split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i];
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) continue;
    const binary = m[1] === "-" && m[2] === "-";
    const add = binary ? 0 : Number(m[1]), del = binary ? 0 : Number(m[2]);
    if (m[3]) files.push({ path: m[3], old: null, add, del, binary });
    else {
      const old = parts[++i], path = parts[++i];
      if (path) files.push({ path, old, add, del, binary });
    }
  }
  return files;
}

// `git diff --name-status -z [-M]`: "M\0path\0", "R100\0old\0new\0".
export function parseNameStatus(out) {
  const parts = out.split("\0");
  const status = new Map();
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") { i++; status.set(parts[++i], letter); }
    else status.set(parts[++i], letter);
  }
  return status;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

// One file's patch: {binary, hunks: [{oldStart, oldLines, newStart, newLines,
// context, rows: [{k: "ctx"|"add"|"del", o, n, text}]}]}.
export function parsePatch(text) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const hunks = [];
  let binary = false, hunk = null, o = 0, n = 0;
  for (const line of lines) {
    const h = HUNK.exec(line);
    if (h) {
      o = Number(h[1]);
      n = Number(h[3]);
      hunk = { oldStart: o, oldLines: h[2] === undefined ? 1 : Number(h[2]), newStart: n, newLines: h[4] === undefined ? 1 : Number(h[4]), context: h[5] ?? "", rows: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") binary = true;
      continue;
    }
    const mark = line[0], body = line.slice(1);
    if (mark === " ") hunk.rows.push({ k: "ctx", o: o++, n: n++, text: body });
    else if (mark === "-") hunk.rows.push({ k: "del", o: o++, n: null, text: body });
    else if (mark === "+") hunk.rows.push({ k: "add", o: null, n: n++, text: body });
    else if (mark === "\\") continue;
    else if (line === "") hunk.rows.push({ k: "ctx", o: o++, n: n++, text: "" });
  }
  return { binary, hunks };
}

// Rows side by side: a context row on both sides; each run of deletions
// faces the additions that follow it, the shorter side padded.
export function pairRows(rows) {
  const out = [];
  for (let i = 0; i < rows.length;) {
    const r = rows[i];
    if (r.k === "ctx") { out.push({ l: r, r }); i++; continue; }
    const dels = [], adds = [];
    while (i < rows.length && rows[i].k === "del") dels.push(rows[i++]);
    while (i < rows.length && rows[i].k === "add") adds.push(rows[i++]);
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) out.push({ l: dels[j] ?? null, r: adds[j] ?? null });
  }
  return out;
}

// The unchanged lines before hunk `index` that the patch leaves out, as
// new-side numbers [from, to] (empty when from > to), and the old/new offset.
export function gapBefore(hunks, index) {
  const h = hunks[index];
  const prev = hunks[index - 1];
  const from = prev ? prev.newStart + prev.newLines : 1;
  return { from, to: h.newStart - 1, shift: h.oldStart - h.newStart };
}

// The unchanged lines after the last hunk, up to `total` new-side lines.
export function gapAfter(hunks, total) {
  const last = hunks.at(-1);
  if (!last || total == null) return { from: 1, to: 0, shift: 0 };
  return { from: last.newStart + last.newLines, to: total, shift: (last.oldStart + last.oldLines) - (last.newStart + last.newLines) };
}

// Context rows for new-side lines [from, to] from the new file's lines.
export function contextRows(newLines, from, to, shift) {
  const rows = [];
  for (let n = from; n <= to; n++) rows.push({ k: "ctx", o: n + shift, n, text: newLines[n - 1] ?? "" });
  return rows;
}

// FNV-1a over the patch's hunks: the same change gives the same mark
// whatever the base commit or the blob ids in the `index` line.
export function fingerprint(text) {
  let h = 0x811c9dc5;
  const body = text.slice(Math.max(0, text.indexOf("\n@@")));
  for (let i = 0; i < body.length; i++) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// A multi-file `git diff` cut at each "diff --git" line, in output order
// (the same order `--numstat` lists the files in).
export function splitPatches(text) {
  const out = [];
  let at = text.startsWith("diff --git ") ? 0 : text.indexOf("\ndiff --git ");
  if (at < 0) return out;
  if (at > 0) at += 1;
  for (;;) {
    const next = text.indexOf("\ndiff --git ", at);
    if (next < 0) { out.push(text.slice(at)); break; }
    out.push(text.slice(at, next + 1));
    at = next + 1;
  }
  return out;
}

// Where each visual line of `text` starts when it wraps at `cols` cells:
// after the last space that fits, else mid-word. Always starts with 0.
export function wrapPoints(text, cols) {
  const starts = [0];
  if (cols < 1) return starts;
  let at = 0;
  while (text.length - at > cols) {
    const space = text.lastIndexOf(" ", at + cols);
    const cut = space > at ? space + 1 : at + cols;
    starts.push(cut);
    at = cut;
  }
  return starts;
}

// The [text, color, ...] spans covering characters [from, to).
export function sliceSpans(spans, from, to) {
  const out = [];
  let at = 0;
  for (const [text, fg, ...rest] of spans) {
    const end = at + text.length;
    if (end > from && at < to) out.push([text.slice(Math.max(0, from - at), Math.min(text.length, to - at)), fg, ...rest]);
    at = end;
    if (at >= to) break;
  }
  return out;
}
