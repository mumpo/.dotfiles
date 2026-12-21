// Opening a Markdown tab: from the overlay copy (cmd-shift-m), a terminal
// link (link.js) or a link in a document. The tab finds itself by its
// launch name ("Markdown <slot>"), then names itself after its file.

import { exec, run } from "herdr";

export const token = () => Date.now().toString(36) + Math.random().toString(36).slice(2);

export const dirname = (p) => p.replace(/\/[^/]*$/, "") || "/";
export const basename = (p) => p.replace(/\/+$/, "").split("/").pop();

// The repo a path is in, else its folder.
export async function rootOf(dir) {
  try {
    const r = await exec("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : dir;
  } catch {
    return dir;
  }
}

// A new Markdown tab in `space`: on `file` (absolute) at `line`, else the navigator over `cwd`.
export function openTab({ file = null, line = null, cwd = null, root = null, space = null }) {
  const slot = token();
  const props = { slot, cwd, ...(root ? { root } : {}), ...(space ? { space } : {}), ...(file ? { file } : {}), ...(line ? { line } : {}) };
  run("tab.new", { mod: "markdown", name: "Markdown " + slot, ...(space ? { space } : {}), props });
}
