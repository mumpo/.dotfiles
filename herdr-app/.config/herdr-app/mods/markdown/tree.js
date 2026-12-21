// The changed files as GitHub's file tree: in each folder, its folders
// first, then its files, each by name; a folder whose only child is a
// folder shows as one row ("src/app"). No host calls, so `node --test`
// covers it.
// Copied from review: here it lists a folder's markdown files.

const byName = (a, b) => a.localeCompare(b, "en", { numeric: true });

// Nodes: {kind: "dir", name, path, children} | {kind: "file", name, path, f}.
export function fileTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let node = root;
    for (const p of parts.slice(0, -1)) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push({ name: parts.at(-1), f });
  }
  const shape = (node, prefix) => {
    const dirs = [...node.dirs].sort(([a], [b]) => byName(a, b)).map(([name, d]) => {
      let label = name, path = prefix + name;
      while (!d.files.length && d.dirs.size === 1) {
        const [[next, child]] = d.dirs;
        label += "/" + next;
        path += "/" + next;
        d = child;
      }
      return { kind: "dir", name: label, path, children: shape(d, path + "/") };
    });
    const leaves = node.files.sort((a, b) => byName(a.name, b.name)).map(({ name, f }) => ({ kind: "file", name, path: f.path, f }));
    return [...dirs, ...leaves];
  };
  return shape(root, "");
}

// The files in the tree's order, top to bottom, so the diff lists them as the tree does.
export function treeOrder(files) {
  const out = [];
  const walk = (nodes) => { for (const n of nodes) n.kind === "dir" ? walk(n.children) : out.push(n.f); };
  walk(fileTree(files));
  return out;
}

// The rows shown: every node with its depth, a folded folder's children left out.
export function treeRows(nodes, folded, depth = 0, out = []) {
  for (const n of nodes) {
    const open = n.kind === "dir" && !folded.has(n.path);
    out.push({ kind: n.kind, name: n.name, path: n.path, f: n.f, depth, open });
    if (open) treeRows(n.children, folded, depth + 1, out);
  }
  return out;
}
