// Following a file that changes on disk: a line diff, the cursor and the
// scroll anchor carried through it, and a 3-way merge of unsaved edits with
// the new text. No host calls, so `node --test` covers it.

// Hunks {a0, a1, b0, b1}: lines a[a0..a1) became b[b0..b1).
export function diffLines(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const A = a.slice(p, a.length - q), B = b.slice(p, b.length - q);
  if (!A.length && !B.length) return [];
  if (!A.length || !B.length || A.length * B.length > 4e6) return [{ a0: p, a1: a.length - q, b0: p, b1: b.length - q }];
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const hunks = [];
  let open = null, i = 0, j = 0;
  const close = () => { if (open) { open.a1 = p + i; open.b1 = p + j; hunks.push(open); open = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { close(); i++; j++; continue; }
    open ??= { a0: p + i, b0: p + j };
    if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) j++;
    else i++;
  }
  close();
  return hunks;
}

// Where old line `line` is in the new text; `inside`: it was changed.
export function mapLine(hunks, line) {
  let delta = 0;
  for (const h of hunks) {
    if (line < h.a0) break;
    if (line < h.a1) return { line: h.b0 + Math.min(line - h.a0, Math.max(0, h.b1 - h.b0 - 1)), inside: true };
    delta += h.b1 - h.b0 - (h.a1 - h.a0);
  }
  return { line: line + delta, inside: false };
}

const starts = (lines) => {
  const out = new Array(lines.length);
  for (let i = 0, o = 0; i < lines.length; i++) { out[i] = o; o += lines[i].length + 1; }
  return out;
};

// `off` in `before` carried to `after`: same line and column when the line
// is untouched, else the changed region's matching line, column clamped.
export function remapOffset(before, after, off, hunks = null) {
  const a = before.split("\n"), b = after.split("\n");
  hunks ??= diffLines(a, b);
  const sa = starts(a), sb = starts(b);
  let line = 0;
  while (line + 1 < sa.length && sa[line + 1] <= off) line++;
  const col = off - sa[line];
  const to = mapLine(hunks, line);
  const nl = Math.max(0, Math.min(b.length - 1, to.line));
  return sb[nl] + Math.min(col, b[nl].length);
}

// base -> ours and base -> theirs combined, or null when both changed the same lines differently.
export function merge3(base, ours, theirs) {
  const B = base.split("\n"), O = ours.split("\n"), T = theirs.split("\n");
  const h1 = diffLines(B, O), h2 = diffLines(B, T);
  const same = (x, y) => x.length === y.length && x.every((v, k) => v === y[k]);
  const out = [];
  let i = 0, x = 0, y = 0;
  while (x < h1.length || y < h2.length) {
    const A = h1[x], C = h2[y];
    let take;
    if (A && C) {
      const touch = (P, Q) => (P.a0 < Q.a1 && Q.a0 < P.a1) || P.a0 === Q.a0 || (P.a0 === P.a1 && P.a0 > Q.a0 && P.a0 < Q.a1);
      if (touch(A, C) || touch(C, A)) {
        if (A.a0 === C.a0 && A.a1 === C.a1 && same(O.slice(A.b0, A.b1), T.slice(C.b0, C.b1))) { take = [A, O]; x++; y++; }
        else return null;
      } else if (A.a0 < C.a0) { take = [A, O]; x++; }
      else { take = [C, T]; y++; }
    } else if (A) { take = [A, O]; x++; }
    else { take = [C, T]; y++; }
    const [h, src] = take;
    out.push(...B.slice(i, h.a0), ...src.slice(h.b0, h.b1));
    i = h.a1;
  }
  out.push(...B.slice(i));
  return out.join("\n");
}
