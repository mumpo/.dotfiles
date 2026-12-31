// Space groups: one level of named, collapsible groups in the Spaces sidebar.
// Pure (no "herdr" import) so tests and every mod that needs it can share it.
// Canonical here; sync-groups.sh copies it into space-group, space-ungroup and
// quick-jump, since mods can't import each other (groups-sync.test.mjs checks).
//
// State, in shared "space.groups": { groups: { [gid]: { title, collapsed } }, of: { [spaceId]: gid } }.
// A group has no position of its own: it sits where its members are in the
// app's space order, and every change here keeps them next to each other there
// (as space.move commands), so ctrl-1..9 and quick jump follow the sidebar.
// A group lives on one machine, as space.move stays inside a machine's block.

export const KEY = "space.groups";

export const normalize = (raw) => ({ groups: { ...(raw?.groups ?? {}) }, of: { ...(raw?.of ?? {}) } });
export const clean = (title) => String(title ?? "").replace(/\s+/g, " ").trim();
export const sameTitle = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();
const machineOf = (s) => s?.machine ?? null;
const ids = (list) => list.map((s) => s.id);

export function groupOf(state, spaceId) {
  const gid = state.of[spaceId];
  return gid && state.groups[gid] ? gid : null;
}

// The sidebar's list: ungrouped spaces and groups, each group where its first
// member is, holding all its members (even ones something else moved away).
export function entries(spaces, state) {
  const out = [], at = new Map();
  for (const s of spaces) {
    const gid = groupOf(state, s.id);
    if (!gid) { out.push({ kind: "space", space: s }); continue; }
    let e = at.get(gid);
    if (!e) {
      const g = state.groups[gid];
      e = { kind: "group", id: gid, title: g.title, collapsed: Boolean(g.collapsed), members: [] };
      at.set(gid, e);
      out.push(e);
    }
    e.members.push(s);
  }
  return out;
}

// Spaces in the order the sidebar shows them, every group open.
export const flatten = (list) => list.flatMap((e) => (e.kind === "space" ? [e.space] : e.members));

// Groups a space on `machine` can join: those with a living member there.
export const groupsOn = (spaces, state, machine) =>
  entries(spaces, state).filter((e) => e.kind === "group" && machineOf(e.members[0]) === machine);

export const findByTitle = (spaces, state, title, machine) =>
  groupsOn(spaces, state, machine).find((e) => sameTitle(e.title, title)) ?? null;

// The space.move commands (1-based, over the whole order) that turn `order`
// into `desired`, simulated so later indexes include earlier moves.
export function planMoves(order, desired) {
  const now = [...order], moves = [];
  for (let i = 0; i < desired.length; i++) {
    const from = now.indexOf(desired[i]);
    if (from === i || from < 0) continue;
    moves.push({ id: desired[i], index: i + 1 });
    now.splice(i, 0, now.splice(from, 1)[0]);
  }
  return moves;
}

// Groups nobody points at are gone (the last space left or closed).
function dropUnused(state) {
  const used = new Set(Object.values(state.of));
  for (const gid of Object.keys(state.groups)) if (!used.has(gid)) delete state.groups[gid];
  return state;
}

// `list` is the wanted order; groups are gathered so their members stay together.
function finish(spaces, state, list) {
  dropUnused(state);
  const desired = ids(flatten(entries(list, state)));
  return { state, moves: planMoves(ids(spaces), desired) };
}

const lastIndex = (list, test) => {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i])) return i;
  return -1;
};
const without = (spaces, gone) => spaces.filter((s) => !gone.has(s.id));
const insert = (list, at, items) => [...list.slice(0, at), ...items, ...list.slice(at)];
// After the last space of `machine`: the bottom of its block.
const endOf = (list, machine) => lastIndex(list, (s) => machineOf(s) === machine) + 1 || list.length;

export const newId = () => `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// Puts a space in the group titled `title` (the existing one, matched trimmed and
// case-insensitive), else in a new group where the space is. Null: nothing to do.
export function assign(spaces, raw, spaceId, title, makeId = newId) {
  const state = normalize(raw);
  const s = spaces.find((x) => x.id === spaceId);
  const name = clean(title);
  if (!s || !name) return null;
  const existing = findByTitle(spaces, state, name, machineOf(s));
  if (existing?.id === groupOf(state, spaceId)) return null;
  let list = without(spaces, new Set([s.id]));
  let gid;
  if (existing) {
    gid = existing.id;
    list = insert(list, lastIndex(list, (x) => groupOf(state, x.id) === gid) + 1, [s]);
  } else {
    do gid = makeId(); while (state.groups[gid]);
    state.groups[gid] = { title: name, collapsed: false };
    list = spaces;
  }
  state.of[s.id] = gid;
  return finish(spaces, state, list);
}

// Takes a space out of its group, just below it.
export function ungroup(spaces, raw, spaceId) {
  const state = normalize(raw);
  const gid = groupOf(state, spaceId);
  const s = spaces.find((x) => x.id === spaceId);
  if (!gid || !s) return null;
  let list = without(spaces, new Set([s.id]));
  const last = lastIndex(list, (x) => groupOf(state, x.id) === gid);
  list = last < 0 ? spaces : insert(list, last + 1, [s]);
  delete state.of[s.id];
  return finish(spaces, state, list);
}

// Dissolves a group; its spaces stay where they are.
export function ungroupAll(raw, gid) {
  const state = normalize(raw);
  if (!state.groups[gid]) return null;
  for (const [id, g] of Object.entries(state.of)) if (g === gid) delete state.of[id];
  delete state.groups[gid];
  return { state, moves: [] };
}

// { state } or { error }: a title is unique among its machine's groups.
export function rename(spaces, raw, gid, title) {
  const state = normalize(raw);
  const name = clean(title);
  if (!state.groups[gid]) return { error: "That group is gone." };
  if (!name) return { error: "A group needs a title." };
  const first = spaces.find((s) => groupOf(state, s.id) === gid);
  const other = findByTitle(spaces, state, name, machineOf(first));
  if (other && other.id !== gid) return { error: `There's already a group called "${other.title}".` };
  state.groups[gid] = { ...state.groups[gid], title: name };
  return { state };
}

export function setCollapsed(raw, gid, collapsed) {
  const state = normalize(raw);
  if (!state.groups[gid] || Boolean(state.groups[gid].collapsed) === collapsed) return null;
  state.groups[gid] = { ...state.groups[gid], collapsed };
  return { state, moves: [] };
}

// Drag and drop. `drag`: { kind: "space" | "group", id }. `target`:
//   { kind: "space", id, after }  a card: before or after it (a space joins that card's group),
//   { kind: "header", id, after } a group's header: its top half is before the group;
//                                 its bottom half is into it (a space) or after it (a group),
//   { kind: "end", machine }      below everything.
// Null: not a move (onto itself, another machine).
export function drop(spaces, raw, drag, target) {
  const state = normalize(raw);
  const groupList = (gid) => spaces.filter((s) => groupOf(state, s.id) === gid);
  const moving = drag.kind === "space" ? spaces.filter((s) => s.id === drag.id) : groupList(drag.id);
  if (!moving.length) return null;
  const machine = machineOf(moving[0]);
  const gone = new Set(ids(moving));
  const list = without(spaces, gone);
  const first = (gid) => list.findIndex((s) => groupOf(state, s.id) === gid);
  const after = (gid) => lastIndex(list, (s) => groupOf(state, s.id) === gid) + 1;
  let at, join = null;

  if (target.kind === "end") {
    if ((target.machine ?? machine) !== machine) return null;
    at = endOf(list, machine);
  } else if (target.kind === "space") {
    const t = spaces.find((s) => s.id === target.id);
    if (!t || gone.has(t.id) || machineOf(t) !== machine) return null;
    const tg = groupOf(state, t.id);
    if (drag.kind === "group" && tg) at = after(tg);
    else {
      at = list.findIndex((s) => s.id === t.id) + (target.after ? 1 : 0);
      join = tg;
    }
  } else if (target.kind === "header") {
    const members = groupList(target.id);
    if (!members.length || machineOf(members[0]) !== machine) return null;
    if (drag.kind === "group" && drag.id === target.id) return null;
    const rest = first(target.id);
    if (!target.after) at = rest < 0 ? spaces.indexOf(members[0]) : rest;
    else if (drag.kind === "group") at = after(target.id);
    else {
      // Into the group: on top when it's open (where the pointer is), last when folded.
      join = target.id;
      at = rest < 0 ? spaces.indexOf(members[0]) : state.groups[target.id].collapsed ? after(target.id) : rest;
    }
  } else return null;

  if (drag.kind === "space") {
    if (join) state.of[drag.id] = join;
    else delete state.of[drag.id];
  }
  return finish(spaces, state, insert(list, at, moving));
}

// A request from outside the UI (the space-group CLI agents use, through spaces-cards):
//   { op: "add", space, title }  into the group titled so, made where the space is if none,
//   { op: "rm", space }          out of its group,
//   { op: "rename", title, to }, { op: "dissolve", title }.
// { result, reply }: `result` as the changes above (null: nothing to apply), `reply` for the caller.
export function request(spaces, raw, req) {
  const state = normalize(raw);
  const fail = (error) => ({ result: null, reply: { ok: false, error } });
  const space = () => spaces.find((s) => s.id === req.space);
  // Titles are unique per machine; a title on two machines needs the UI.
  const titled = () => {
    const found = entries(spaces, state).filter((e) => e.kind === "group" && sameTitle(e.title, req.title));
    return found.length === 1 ? found[0] : found.length ? `More than one group is called "${clean(req.title)}".` : `No group is called "${clean(req.title)}".`;
  };
  switch (req?.op) {
    case "add": {
      if (!space()) return fail(`No space ${req.space}.`);
      if (!clean(req.title)) return fail("A group needs a title.");
      const result = assign(spaces, state, req.space, req.title);
      const next = result?.state ?? state;
      return { result, reply: { ok: true, group: next.groups[groupOf(next, req.space)].title, changed: Boolean(result) } };
    }
    case "rm": {
      if (!space()) return fail(`No space ${req.space}.`);
      const result = ungroup(spaces, state, req.space);
      return result ? { result, reply: { ok: true } } : fail("That space isn't in a group.");
    }
    case "rename": {
      const group = titled();
      if (typeof group === "string") return fail(group);
      const r = rename(spaces, state, group.id, req.to);
      return r.error ? fail(r.error) : { result: { state: r.state, moves: [] }, reply: { ok: true, group: r.state.groups[group.id].title } };
    }
    case "dissolve": {
      const group = titled();
      if (typeof group === "string") return fail(group);
      return { result: ungroupAll(state, group.id), reply: { ok: true } };
    }
    default:
      return fail(`Unknown op "${req?.op}": use add, rm, rename or dissolve.`);
  }
}

// Forgets spaces that closed: ones seen alive this session and gone now, or any
// missing one once every machine's layout has loaded (`allReady`). Null: unchanged.
export function prune(spaces, raw, seen, allReady) {
  const state = normalize(raw);
  const live = new Set(ids(spaces));
  let changed = false;
  for (const id of Object.keys(state.of)) {
    if (live.has(id) || !(allReady || seen.has(id))) continue;
    delete state.of[id];
    changed = true;
  }
  const before = Object.keys(state.groups).length;
  dropUnused(state);
  for (const [id, gid] of Object.entries(state.of)) if (!state.groups[gid]) { delete state.of[id]; changed = true; }
  return changed || Object.keys(state.groups).length !== before ? state : null;
}
