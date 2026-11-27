import { expect, mock, test } from "bun:test";
import { rowsFor, rowKey, move, reconcile, range } from "./model.js";
import { actionFor, keyName, keyEvent } from "./keys.js";

const run = mock(() => {}), exec = mock(async () => ({ code: 0, stdout: "", stderr: "" }));
const overlay = mock(() => {});
mock.module("herdr", () => ({
  exec, run, openOverlay: overlay, closeOverlay() {}, checking: () => true,
  props: () => ({}), focused: () => ({ pane: "p", space: "s" }),
  spaces: () => [{ id: "s", active: true, folder: "/repo", tabs: [{ id: "t" }] }],
  panes: () => [{ pane: "p", tab: "t", cwd: "/repo/sub" }],
  nextCommand: () => new Promise(() => {}), theme() {}, home: () => "/home", appHome: () => "/config",
  watchFolder() {}, knownAgents() {}, agents() {}, notify() {},
}));
mock.module("gpui-kit", () => ({ View: class {}, div() {}, svg() {} }));
const context = () => ({
  focus_handle: () => ({ focus: mock(() => {}), is_focused: () => true }),
  spawn() {}, notify: mock(() => {}), stop_propagation: mock(() => {}), timer: { after() {}, every() {} },
});
mock.module("gpui-base", () => ({
  v_flex() {}, h_flex() {}, Input: {}, ScrollHandle: { new: () => ({ scroll_to_item: mock(() => {}) }) },
  InputState: { new: () => {
    let value = "";
    const events = {};
    return { value: () => value, set_value: next => { value = next; }, on: (name, handler) => { events[name] = handler; },
      focus: () => events.focus?.({}, context()) };
  } },
}));
globalThis.localStorage = { getItem: () => null, setItem() {} };
const { default: Todo } = await import("./main.js");
const { takeDue, suggest } = await import("./dates.js");

function snapshot() {
  return { folder: "/repo", suggestions: ["Import me"], fileRevision: "file-v1", projects: [
    { folder: "/repo", name: "repo", revision: "v1", opts: { log: true, sync: false }, items: [
      { id: "a", text: "First", done: false }, { id: "b", text: "Second", done: false },
      { id: "c", text: "Finished", done: true, doneOn: "2026-11-01" },
    ] },
    { folder: "/other", name: "other", revision: "v2", items: [{ id: "z", text: "Other", done: false }] },
  ] };
}
function view() {
  const cx = context(), v = new Todo();
  v.init({}, cx);
  v.location = { cwd: "/repo", remote: false };
  v.acceptSnapshot(snapshot());
  return [v, cx];
}

test("arrows and Vim movement clamp, skip labels, and reveal the row", () => {
  const [v, cx] = view();
  v.key({ key: "k" }, cx);
  expect(v.row().id).toBe("a");
  v.key({ key: "j" }, cx);
  expect(v.row().id).toBe("b");
  v.key({ key: "down" }, cx);
  expect(v.row().kind).toBe("suggestion");
  v.key({ key: "down" }, cx);
  expect(v.row().kind).toBe("done");
  v.key({ key: "down" }, cx);
  expect(v.row().kind).toBe("done");
  expect(v.scroll.scroll_to_item).toHaveBeenLastCalledWith(4);
  expect(move([], null, 1)).toBeNull();
});

test("completion, import, and section activation use the same keyboard entrypoint", () => {
  const [v, cx] = view();
  v.mutate = mock(() => {});
  v.key({ key: "enter" }, cx);
  expect(v.mutate.mock.calls[0].slice(0, 2)).toEqual(["/repo", [{ op: "done", id: "a" }]]);
  v.cursor = rowKey(v.rows().find(row => row.kind === "suggestion"));
  v.key({ key: "enter" }, cx);
  expect(v.mutate.mock.calls[1].slice(0, 2)).toEqual(["/repo", [{ op: "import", text: "Import me" }]]);
  v.cursor = rowKey(v.rows().find(row => row.kind === "done"));
  v.key({ key: "enter" }, cx);
  expect(v.rows().some(row => row.id === "c")).toBe(true);
});

test("shift-J/K extends bulk selection and All view disables bulk selection", () => {
  const [v, cx] = view();
  v.key(keyEvent("J"), cx);
  expect([...v.selected]).toEqual(["/repo:a", "/repo:b"]);
  v.key(keyEvent("K"), cx);
  expect([...v.selected]).toEqual(["/repo:a"]);
  v.switchMode("all", cx);
  v.key({ key: "space" }, cx);
  expect(v.selected.size).toBe(0);
});

test("external edits retain the cursor by ID and remove stale bulk picks", () => {
  const rows = rowsFor(snapshot(), "here", false, 5);
  const next = reconcile(rows.filter(row => row.id !== "a"), "/repo:b", new Set(["/repo:a", "/repo:b"]));
  expect(next.cursor).toBe("/repo:b");
  expect([...next.selected]).toEqual(["/repo:b"]);
  expect(range(rows, "/repo:a", "/repo:b")).toEqual(["/repo:a", "/repo:b"]);
});

test("letters and question marks in an input never invoke list actions", () => {
  const [v, cx] = view();
  v.inputFocus = true;
  v.mutate = mock(() => {});
  for (const key of ["j", "k", "a", "e", "d", "x", "s", "?", "space"]) expect(v.key({ key }, cx)).toBe(false);
  expect(v.mutate).not.toHaveBeenCalled();
  v.input.set_value("Fix it @tom");
  expect(v.key({ key: "tab" }, cx)).toBe(true);
  expect(v.input.value()).toContain("@tomorrow");
  v.key({ key: "escape" }, cx);
  expect(v.inputFocus).toBe(false);
  expect(v.input.value()).toBe("");
});

test("modified pane shortcuts pass through; automation preserves shifted keys", () => {
  for (const key of ["h", "j", "k", "l"]) expect(keyName({ key, modifiers: { control: true } })).toBeNull();
  expect(keyName(keyEvent("J"))).toBe("J");
  expect(keyName(keyEvent("?"))).toBe("?");
  expect(keyName({ key: "/", modifiers: { shift: true } })).toBe("?");
  expect(actionFor({ input: false, menu: true }, "enter")).toBe("dispatch");
});

test("Escape backs out of agent actions and selection before dismissing", () => {
  const [v, cx] = view();
  v.panelFocus.dismiss = mock(() => {});
  v.selected.add(v.cursor);
  v.menu = { options: [], at: 0 };
  v.key({ key: "escape" }, cx);
  expect(v.menu).toBeNull();
  expect(v.selected.size).toBe(1);
  v.key({ key: "escape" }, cx);
  expect(v.selected.size).toBe(0);
  expect(v.panelFocus.dismiss).not.toHaveBeenCalled();
  v.key({ key: "escape" }, cx);
  expect(v.panelFocus.dismiss).toHaveBeenCalledTimes(1);
});

test("delete requires a second action on the same target", () => {
  const [v, cx] = view();
  v.mutate = mock(() => {});
  v.key({ key: "d" }, cx);
  expect(v.mutate).not.toHaveBeenCalled();
  v.key({ key: "j" }, cx);
  v.key({ key: "d" }, cx);
  expect(v.mutate).not.toHaveBeenCalled();
  v.key({ key: "d" }, cx);
  expect(v.mutate.mock.calls[0].slice(0, 2)).toEqual(["/repo", [{ op: "delete", id: "b" }]]);
});

test("project context follows the focused pane using its tab membership", () => {
  const [v] = view();
  expect(v.currentLocation()).toEqual({ space: "s", cwd: "/repo/sub", remote: false });
});

test("editing retains its starting revision across background refreshes", () => {
  const [v, cx] = view();
  v.edit(cx);
  const newer = snapshot();
  newer.projects[0].revision = "v3";
  newer.projects[0].items[0].text = "Agent changed this";
  v.acceptSnapshot(newer);
  v.editInput.set_value("My edit");
  v.mutate = mock(() => {});
  v.submit(cx);
  expect(v.mutate.mock.calls[0][4]).toBe("v1");
  expect(v.editInput.value()).toBe("My edit");
});

test("agent menus are invalidated if a target changes externally", () => {
  const [v] = view();
  v.menu = { targets: [v.row()], options: [], at: 0 };
  const newer = snapshot();
  newer.projects[0].items[0].done = true;
  v.acceptSnapshot(newer);
  expect(v.menu).toBeNull();
  expect(v.error).toContain("changed externally");
});

test("dispatch uses stable completion IDs and sends literal task text", async () => {
  const [v, cx] = view();
  const tasks = [];
  cx.spawn = fn => tasks.push(fn(cx));
  const target = { ...v.row(), text: "Fix 'quotes' & $(literal)" };
  v.menu = { targets: [target], options: [{ type: "new", agent: { name: "Claude", run: ["claude"] }, label: "New Claude" }], at: 0 };
  run.mockClear();
  v.dispatch(cx);
  await Promise.all(tasks);
  const call = run.mock.calls.find(([name]) => name === "tab.new");
  expect(call[1].argv).toEqual(["claude"]);
  expect(call[1].task).toContain("Fix 'quotes' & $(literal)");
  expect(call[1].task).toContain("todo -p '/repo' done 'a'");
  expect(call[1].folder).toBe("/repo");
});

test("reference due phrases, explicit timestamps, and suggestions work", () => {
  expect(takeDue("Ship @2027-03-04 14:30")).toEqual({ text: "Ship", due: "2027-03-04 14:30" });
  expect(takeDue("Review @next week morning").due).toMatch(/^\d{4}-\d{2}-\d{2} 09:00$/);
  expect(takeDue("Fix @in 2 hours").due).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  expect(takeDue("Keep @unknown words")).toEqual({ text: "Keep @unknown words", due: null });
  expect(suggest("Ship @tom", []).some(x => x.insert === "@tomorrow")).toBe(true);
});
