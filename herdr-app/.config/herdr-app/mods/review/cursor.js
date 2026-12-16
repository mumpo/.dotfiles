// The keyboard cursor's stops over the review's items, and how it moves
// between them. A stop is named by a key that survives a rebuild: `o:<n>` /
// `n:<n>` a line on the old/new side, `fold:<hunk index>` / `fold:tail` the
// hidden lines before a hunk or after the last one, `large` a diff waiting
// for "Load diff", `head` the header of a file with nothing else to stop on
// (collapsed, binary, loading). No host calls, so `node --test` covers it.

// Per file in page order: {fi, path, head (its header's item index), list}.
// Stops are in item order; on a split row the old half comes first.
export function stops(items) {
  const files = [];
  let cur = null;
  for (const it of items) {
    if (it.kind === "header") {
      cur = { fi: it.fi, path: it.f.path, head: it.i, list: [] };
      files.push(cur);
      continue;
    }
    if (!cur || it.fi !== cur.fi) continue;
    if (it.kind === "pair") {
      if (it.l) cur.list.push({ key: `o:${it.l.o}`, i: it.i, side: "old", row: it.l });
      if (it.r) cur.list.push({ key: `n:${it.r.n}`, i: it.i, side: "new", row: it.r });
    } else if (it.kind === "line") {
      const old = it.row.k === "del";
      cur.list.push({ key: old ? `o:${it.row.o}` : `n:${it.row.n}`, i: it.i, side: old ? "old" : "new", row: it.row });
    } else if (it.kind === "hunk" && it.hidden > 0) {
      cur.list.push({ key: `fold:${it.hi}`, i: it.i, side: null, fold: it.hi });
    } else if (it.kind === "tail") {
      cur.list.push({ key: "fold:tail", i: it.i, side: null, fold: "tail" });
    } else if (it.kind === "large") {
      cur.list.push({ key: "large", i: it.i, side: null });
    }
  }
  for (const f of files) if (!f.list.length) f.list.push({ key: "head", i: f.head, side: null });
  return files;
}

// The stops j/k walk in a file: in a split view, one side's lines and the
// folds (a side with no lines at all: everything).
export function walk(file, side, split) {
  if (!split) return file.list;
  const mine = file.list.filter((s) => !s.side || s.side === side);
  return mine.some((s) => s.side) ? mine : file.list;
}

// The file and stop a cursor {path, key, i} is on now: by key, else (after
// a split/unified switch) by the line's number on the other key, else the
// stop nearest its old place in the same file, else the nearest file's.
export function resolve(files, cur) {
  if (!cur || !files.length) return null;
  const fileIdx = files.findIndex((f) => f.path === cur.path);
  if (fileIdx < 0) {
    const near = files.reduce((b, f, k) => (Math.abs(f.head - cur.i) < Math.abs(files[b].head - cur.i) ? k : b), 0);
    return { fileIdx: near, stop: nearestStop(files[near].list, cur.i) };
  }
  const file = files[fileIdx];
  let stop = file.list.find((s) => s.key === cur.key);
  if (!stop && /^[on]:/.test(cur.key)) {
    const n = Number(cur.key.slice(2)), field = cur.key[0];
    stop = file.list.find((s) => s.row && s.row[field] === n);
  }
  return { fileIdx, stop: stop ?? nearestStop(file.list, cur.i) };
}

function nearestStop(list, i) {
  return list.reduce((b, s) => (Math.abs(s.i - i) < Math.abs(b.i - i) ? s : b), list[0]);
}

// One stop down (dir 1) or up (-1), into the next or previous file at its
// ends; null at the page's ends.
export function step(files, at, side, split, dir) {
  let list = walk(files[at.fileIdx], side, split);
  const k = list.indexOf(at.stop);
  if (k >= 0 && list[k + dir]) return { fileIdx: at.fileIdx, stop: list[k + dir] };
  if (k < 0) {
    // Not on this side's walk (a fold seen from the other side): the next one by place.
    const next = dir > 0 ? list.find((s) => s.i > at.stop.i) : list.filter((s) => s.i < at.stop.i).at(-1);
    if (next) return { fileIdx: at.fileIdx, stop: next };
  }
  const fileIdx = at.fileIdx + dir;
  if (fileIdx < 0 || fileIdx >= files.length) return null;
  list = walk(files[fileIdx], side, split);
  return { fileIdx, stop: dir > 0 ? list[0] : list.at(-1) };
}

// A file's first added or deleted line, else its first stop.
export function firstChange(file) {
  return file.list.find((s) => s.row && s.row.k !== "ctx") ?? file.list[0];
}

// The same row's other half, else the nearest line on that side; null when
// that side has no lines in this file.
export function otherSide(file, stop, side) {
  const lines = file.list.filter((s) => s.side === side);
  if (!lines.length) return null;
  return lines.find((s) => s.i === stop.i) ?? nearestStop(lines, stop.i);
}

// The stop on `side` whose item starts nearest `y` (page px), any file.
export function nearestAt(files, side, split, offsets, y) {
  let best = null;
  files.forEach((file, fileIdx) => {
    for (const stop of walk(file, side, split)) {
      const d = Math.abs(offsets[stop.i] - y);
      if (!best || d < best.d) best = { fileIdx, stop, d };
    }
  });
  return best && { fileIdx: best.fileIdx, stop: best.stop };
}

// `want` held to the line's characters (0 on an empty line).
export function clampCol(text, want) {
  return Math.max(0, Math.min(want, text.length - 1));
}

const utf8 = (cp) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);

// A column of the tab-expanded line as a byte offset into the raw line (what
// nvim's cursor() takes); a column inside a tab is the tab.
export function byteCol(raw, col, tab = 4) {
  let w = 0, bytes = 0;
  for (const ch of raw) {
    const cw = ch === "\t" ? tab - (w % tab) : ch.length;
    if (w + cw > col) return bytes;
    w += cw;
    bytes += utf8(ch.codePointAt(0));
  }
  return bytes;
}
