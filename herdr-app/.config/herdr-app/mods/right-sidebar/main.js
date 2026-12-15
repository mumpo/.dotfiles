// The right sidebar's header: it sits on the tab bar's row. Icons on the left
// pick which view of the "panel-body" stack shows; the icon on the right hides
// the sidebar (the tab bar then shows the same icon to bring it back).

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { focused, layout, run, theme } from "herdr";

const VIEWS = [["files", "Files", "mods/right-sidebar/files.svg"], ["changes", "Changes", "mods/right-sidebar/changes.svg"], ["pr", "PR", "mods/pr/pr.svg"]];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const toggleSidebar = () => run("layout.toggle", { id: "panel" });

// Show `id` and give it the keyboard, so the sidebar takes focus like a pane:
// from the active pane, `pane.go right` reaches the focusable view beside it.
function showView(id) {
  run("layout.select", { stack: "panel-body", child: id });
  run("layout.show", { id: "panel" });
  const pane = focused()?.pane;
  if (pane) run("pane.focus", { pane });
  run("pane.go", { direction: "right" });
}

function iconButton(t, id, icon, label, on, action) {
  return div().id(id).size(28).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
    .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
    .when(!on, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
    .tooltip(label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click(action)
    .child(svg(icon).size(15));
}

export default class RightSidebar extends View {
  render() {
    const t = theme();
    const active = find(layout(), "panel-body")?.active ?? "files";
    return h_flex().size_full().px(8).gap(2).items_center().bg(t.chrome).border_l(1).border_color(t.border)
      .children(VIEWS.map(([id, label, icon]) => iconButton(t, `rsb-${id}`, icon, label, active === id, () => showView(id))))
      .child(div().flex_1())
      .child(iconButton(t, "rsb-toggle", "mods/right-sidebar/sidebar-right.svg", "Hide sidebar", false, toggleSidebar));
  }
}
