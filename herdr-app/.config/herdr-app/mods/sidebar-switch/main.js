// Spaces / Agents tabs for the sidebar: picks which child of the "sidebar-body"
// stack shows. Spaces is the default (the layout's `active`).

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run, theme } from "herdr";

const TABS = [["spaces", "Spaces"], ["agents", "Agents"]];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class SidebarSwitch extends View {
  render() {
    const t = theme();
    const root = layout();
    const active = find(root, "sidebar-body")?.active ?? "spaces";
    const narrow = (find(root, "sidebar")?.size?.px ?? Infinity) < 160;
    return h_flex().size_full().px(narrow ? 0 : 8).gap(4).items_center().justify_center().bg(t.chrome)
      .children(TABS.map(([id, label]) => div().id(`sidebar-tab-${id}`).h(26).px(narrow ? 6 : 12).flex().items_center().justify_center().rounded(6).text_size(12.5)
        .when(!narrow, (el) => el.flex_1())
        .cursor_pointer()
        .text_color(active === id ? t.foreground : t.dim)
        .when(active === id, (el) => el.bg(t.selected).font_semibold())
        .when(active !== id, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click(() => run("layout.select", { stack: "sidebar-body", child: id }))
        .child(narrow ? label[0] : label)));
  }
}
