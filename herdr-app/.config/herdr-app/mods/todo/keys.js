export const LIST_KEYS = [
  { caps: ["j", "↓"], label: "next row", keys: ["j", "down"], action: "down" },
  { caps: ["k", "↑"], label: "previous row", keys: ["k", "up"], action: "up" },
  { caps: ["Enter"], label: "complete / expand / import", keys: ["enter"], action: "activate" },
  { caps: ["a"], label: "add a task", keys: ["a"], action: "add" },
  { caps: ["e"], label: "edit current task", keys: ["e"], action: "edit" },
  { caps: ["Space"], label: "select task (project view)", keys: ["space", " "], action: "select" },
  { caps: ["J", "K"], label: "extend selection down / up", keys: ["J", "K"], action: "range" },
  { caps: ["x"], label: "toggle completion", keys: ["x"], action: "toggle" },
  { caps: ["s"], label: "send to agent", keys: ["s"], action: "send" },
  { caps: ["d"], label: "delete (press twice to confirm)", keys: ["d"], action: "delete" },
  { caps: ["?"], label: "all keys", keys: ["?"], action: "help" },
  { caps: ["Esc"], label: "cancel / close sidebar", keys: ["escape"], action: "escape" },
];
export const INPUT_KEYS = [
  { caps: ["Enter"], label: "save task", keys: ["enter"], action: "submit" },
  { caps: ["↑", "↓"], label: "move through suggestions", keys: ["up", "down"], action: "suggest" },
  { caps: ["Tab"], label: "accept suggestion", keys: ["tab"], action: "accept" },
  { caps: ["Esc"], label: "cancel and return to list", keys: ["escape"], action: "escape" },
];
export const AGENT_KEYS = [
  LIST_KEYS[0], LIST_KEYS[1],
  { caps: ["Enter"], label: "send / start agent", keys: ["enter"], action: "dispatch" },
  LIST_KEYS[10],
  { caps: ["Esc"], label: "back to tasks", keys: ["escape"], action: "escape" },
];

export function keyName(event) {
  const m = event.modifiers ?? {};
  if (m.platform || m.control || m.alt) return null;
  if (m.shift && event.key === "/") return "?";
  return m.shift && /^[a-z]$/.test(event.key) ? event.key.toUpperCase() : event.key;
}

export function keyEvent(key) {
  return { key: key.length === 1 ? key.toLowerCase() : key, modifiers: { shift: key.length === 1 && key !== key.toLowerCase() } };
}

export const tableFor = state => state.input ? INPUT_KEYS : state.menu ? AGENT_KEYS : LIST_KEYS;
export const actionFor = (state, key) => tableFor(state).find(entry => entry.keys.includes(key))?.action;
