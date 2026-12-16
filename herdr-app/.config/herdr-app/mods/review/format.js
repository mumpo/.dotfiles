// Review comments as the message a chat gets: what was compared, then each
// comment under the file and lines it's about, in file order. Pure.

export const lineLabel = (c) => c.side == null ? "(whole file)"
  : c.start === c.end ? `:${c.start}` : `:${c.start}-${c.end}`;

export function where(c) {
  if (c.side == null) return `${c.path} (whole file)`;
  return `${c.side === "old" ? "(old) " : ""}${c.path}${lineLabel(c)}`;
}

// {base, head, from, to}: ref names and short shas; files: paths in diff
// order (comments on others go last).
export function formatComments(comments, { base, head, from, to, files = [] }) {
  const order = new Map(files.map((p, i) => [p, i]));
  const rank = (c) => order.get(c.path) ?? files.length;
  const sorted = [...comments].sort((a, b) =>
    rank(a) - rank(b) || a.path.localeCompare(b.path)
    || (a.side == null ? -1 : 0) - (b.side == null ? -1 : 0)
    || (a.start ?? 0) - (b.start ?? 0) || (a.side === "old" ? 0 : 1) - (b.side === "old" ? 0 : 1));
  const range = from ? (to ? ` (${from}..${to})` : ` (from ${from})`) : "";
  const out = [`Review comments on ${head} vs ${base}${range}:`];
  for (const c of sorted) {
    const block = [where(c)];
    const quote = (c.quote ?? "").replace(/\n+$/, "");
    if (c.side != null && quote) {
      const lines = quote.split("\n");
      const shown = lines.length > 12 ? [...lines.slice(0, 12), "…"] : lines;
      block.push(...shown.map((l) => `> ${l}`));
    }
    block.push(c.text.trim());
    out.push(block.join("\n"));
  }
  return out.join("\n\n");
}
