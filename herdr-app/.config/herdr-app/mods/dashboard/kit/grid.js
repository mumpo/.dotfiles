// Where the widgets sit, from the layout tree alone (pure, tested by grid.test.mjs):
// dashboard-body is a row of columns of widget blocks, so up and down step within
// a column, and left and right go to the next column's widget that overlaps this
// one the most. Each block's span in its column comes from its weight (a px size
// counts as weight 1).

const visible = (n) => n && !n.hidden;
const widgetOf = (n) => n?.type === "block" && n.content?.mod === "dashboard" ? n.content.props?.widget ?? null : null;

export function findBody(node) {
  if (node?.id === "dashboard-body") return node;
  for (const child of node?.children ?? []) {
    const found = findBody(child);
    if (found) return found;
  }
  return null;
}

// [[{id, span: [from, to]}, ...] per column], left to right.
export function grid(body) {
  return (body?.children ?? []).filter(visible).map((col) => {
    const blocks = (col.type === "block" ? [col] : (col.children ?? []).filter(visible)).filter(widgetOf);
    const weights = blocks.map((b) => b.size?.weight ?? 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let at = 0;
    return blocks.map((b, i) => {
      const span = [at / total, (at + weights[i]) / total];
      at += weights[i];
      return { id: widgetOf(b), span };
    });
  }).filter((col) => col.length);
}

export const firstWidget = (body) => grid(body)[0]?.[0]?.id ?? null;

export const hasWidget = (body, id) => grid(body).some((col) => col.some((w) => w.id === id));

// The props of the block placing widget `id` (its job overrides), or null.
export function widgetProps(node, id) {
  if (widgetOf(node) === id) return node.content.props;
  for (const child of node?.children ?? []) {
    const found = widgetProps(child, id);
    if (found) return found;
  }
  return null;
}

// The widget `direction` of `id`, or null at an edge (the first widget when `id` isn't in the layout).
export function neighbour(body, id, direction) {
  const g = grid(body);
  const c = g.findIndex((col) => col.some((w) => w.id === id));
  if (c < 0) return firstWidget(body);
  const r = g[c].findIndex((w) => w.id === id);
  if (direction === "up") return g[c][r - 1]?.id ?? null;
  if (direction === "down") return g[c][r + 1]?.id ?? null;
  const col = g[c + (direction === "left" ? -1 : 1)];
  if (!col) return null;
  const [a, b] = g[c][r].span;
  const overlap = (w) => Math.min(b, w.span[1]) - Math.max(a, w.span[0]);
  return col.reduce((best, w) => (overlap(w) > overlap(best) ? w : best)).id;
}
