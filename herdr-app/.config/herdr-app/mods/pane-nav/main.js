// ctrl-h/j/k/l: hand the key to nvim when it is in front of the focused
// terminal (it moves between its own splits and crosses to herdr at an edge),
// else move pane focus. Lives in a zero-size layout block so key commands
// (`pane-nav.left`, ...) reach it without opening an overlay. The block sits in
// the root row, outside the activities stack, so the keys work in every activity.

import { View, div } from "gpui-kit";
import { exec, focused, nextCommand, panes, run, shared, spaces } from "herdr";

const KEYS = { left: "ctrl+h", down: "ctrl+j", up: "ctrl+k", right: "ctrl+l" };
const VIM = /^g?(view|l?n?vim?x?)(diff)?$/;

async function go(direction) {
  // The Dashboard moves between its own widgets (pane.go doesn't reach them).
  if (shared("activity.current") === "dashboard") {
    run(`dashboard.${direction}`);
    return;
  }
  const terminal = focused()?.terminal;
  try {
    const info = terminal ? JSON.parse((await exec("hc", ["get", terminal])).stdout) : null;
    if (terminal && VIM.test((info?.foreground?.name ?? "").toLowerCase())) {
      await exec("hc", ["keys", terminal, KEYS[direction]]);
      return;
    }
  } catch (e) {}
  run("pane.go", { direction });
}

// cmd-shift-up/down: step through the sidebar's rows (each space's tabs, in the
// order the Spaces list draws them: this computer first, then machines by name;
// settled tabs hidden unless selected), wrapping at the ends.
function stepSidebar(by) {
  const all = spaces();
  const machines = [null, ...[...new Set(all.map((s) => s.machine).filter(Boolean))].sort()];
  const tabs = machines.flatMap((m) => all.filter((s) => (s.machine ?? null) === m)
    .flatMap((s) => (s.tabs ?? []).filter((c) => !c.settled || c.active).map((c) => ({ ...c, space: s }))));
  if (!tabs.length) return;
  const now = tabs.findIndex((c) => c.active && c.space.active);
  const next = tabs[(now < 0 ? (by > 0 ? 0 : tabs.length - 1) : (now + by + tabs.length) % tabs.length)];
  run("tab.select", { id: next.id });
}

export default class PaneNav extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        const c = await nextCommand();
        if (KEYS[c]) go(c);
        else if (c === "sidebar-up") stepSidebar(-1);
        else if (c === "sidebar-down") stepSidebar(1);
        else if (c === "close") {
          const p = panes().find(x => x.pane === focused()?.pane);
          run(p?.mod === "chat" ? "tab.close" : "pane.close");
        }
        // The host's tab.new takes a mod pane's launch folder; start where the chat is now, or in the review's repo (a markdown tab's folder).
        else if (c === "new-tab") {
          const p = panes().find(x => x.pane === focused()?.pane);
          const cwd = p && !p.terminal ? (shared("chat.cwd")?.[p.tab] ?? shared("review.root")?.[p.tab] ?? shared("markdown.root")?.[p.tab]) : null;
          run("tab.new", cwd ? { folder: cwd } : {});
        }
        else if (c === "show-pr") {
          run("layout.show", { id: "panel" });
          run("layout.select", { stack: "panel-body", child: "pr" });
        }
      }
    });
  }

  render() {
    return div();
  }
}
