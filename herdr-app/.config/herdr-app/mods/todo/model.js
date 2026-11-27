export const rowKey = row => row.kind === "task" ? `${row.folder}:${row.id}` : `${row.kind}:${row.text ?? row.folder ?? ""}`;

export function rowsFor(snapshot, mode, doneOpen, doneShown) {
  if (!snapshot) return [];
  const projects = snapshot.projects.filter(p => mode === "all" || p.folder === snapshot.folder);
  const tasks = projects.flatMap(p => p.items.map(item => ({ ...item, folder: p.folder, project: p.name, kind: "task" })));
  const open = tasks.filter(item => !item.done).sort((a, b) => (a.due ?? "~").localeCompare(b.due ?? "~"));
  const done = tasks.filter(item => item.done).sort((a, b) => (b.doneOn ?? "").localeCompare(a.doneOn ?? ""));
  const rows = [...open];
  if (mode === "here" && snapshot.suggestions.length) {
    rows.push({ kind: "label", text: "From TODO.md" });
    rows.push(...snapshot.suggestions.map(text => ({ kind: "suggestion", text, folder: snapshot.folder })));
  }
  if (done.length) {
    rows.push({ kind: "done", text: "Done", count: done.length });
    if (doneOpen) {
      rows.push(...done.slice(0, doneShown));
      if (done.length > doneShown) rows.push({ kind: "more", text: "Show 10 more" });
    }
  }
  return rows;
}

export function reconcile(rows, cursor, selected) {
  const eligible = rows.filter(row => row.kind !== "label");
  const keys = new Set(rows.filter(row => row.kind === "task").map(rowKey));
  return {
    cursor: eligible.some(row => rowKey(row) === cursor) ? cursor : eligible[0] ? rowKey(eligible[0]) : null,
    selected: new Set([...selected].filter(key => keys.has(key))),
  };
}

export function move(rows, cursor, delta) {
  const eligible = rows.filter(row => row.kind !== "label");
  if (!eligible.length) return null;
  const i = Math.max(0, eligible.findIndex(row => rowKey(row) === cursor));
  return rowKey(eligible[Math.max(0, Math.min(eligible.length - 1, i + delta))]);
}

export function range(rows, anchor, cursor) {
  const a = rows.findIndex(row => rowKey(row) === anchor), b = rows.findIndex(row => rowKey(row) === cursor);
  if (a < 0 || b < 0) return [];
  return rows.slice(Math.min(a, b), Math.max(a, b) + 1).filter(row => row.kind === "task").map(rowKey);
}
