// Cmd-click on a markdown file's path in a terminal: open it in a Markdown
// tab of the terminal's space, at the path's line. Remote and unresolved
// paths pass to the next handler.

import { dirname, openTab, rootOf } from "./open.js";

export async function handleLink({ link, source }) {
  if (link.kind !== "file" || !link.path || source.machine) return "pass";
  const root = await rootOf(dirname(link.path));
  openTab({ file: link.path, line: link.line ?? null, cwd: source.cwd ?? root, root, space: source.space });
  return "handled";
}
