// What a widget row can do when clicked: leave the dashboard for a space, open
// something there, start an agent on it, or open a link outside Herdr.

import { exec, run, setShared, shared, spaces } from "herdr";

// Mirrors activity-bar's selectActivity (mods can't import each other).
export function switchActivity(id) {
  run("layout.select", { stack: "activities", child: `${id}-activity` });
  setShared("activity.current", id);
  if (id === "spaces") {
    const pane = shared("activity.lastPane");
    if (pane) run("pane.focus", { pane });
  }
}

export const openUrl = (url) => exec("open", [url]);

export function goToSpace(space) {
  switchActivity("spaces");
  run("space.select", { id: space });
}

const local = (s) => !s.machine;
export const spaceFor = (folder) => spaces().find(s => local(s) && s.folder === folder) ?? null;

export async function ensureSpace(cx, folder) {
  const found = spaceFor(folder);
  if (found) return found;
  run("space.new", { folder });
  for (let i = 0; i < 100; i++) {
    await cx.sleep(50);
    const made = spaceFor(folder);
    if (made) return made;
  }
  throw new Error(`no space opened in ${folder}`);
}

// A mod tab (review, pr, markdown…) in the space for `folder`, made if missing.
export async function openInSpace(cx, { folder, mod, props, name }) {
  const space = await ensureSpace(cx, folder);
  switchActivity("spaces");
  run("tab.new", { space: space.id, mod, props, name });
}

// An agent tab working on `prompt`, in the space for `folder`.
export function startAgent({ folder, prompt, argv = ["claude"], name }) {
  const found = spaceFor(folder);
  switchActivity("spaces");
  if (found) run("tab.new", { space: found.id, argv, task: prompt, name });
  else run("space.new", { folder, argv, task: prompt, tab: name });
}
