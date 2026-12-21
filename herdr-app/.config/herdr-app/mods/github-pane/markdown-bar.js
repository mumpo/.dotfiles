// A Markdown pane's header row: the navigator toggle, the file (or the
// folder when none is open), the save state and the vim mode. The tab
// publishes what to show in shared "markdown.bar" by tab and takes clicks
// back from "markdown.do" ({action, at}).

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { setShared, shared } from "herdr";

const ICON = "mods/markdown";
const stop = (_e, cx) => cx.stop_propagation();

function act(tab, action) {
  setShared("markdown.do", { ...(shared("markdown.do") ?? {}), [tab]: { action, at: Date.now() } });
}

export function markdownBar(t, tab, bar) {
  const row = h_flex().size_full().px(10).gap(6).items_center().bg(t.chrome).text_size(12).overflow_hidden();
  if (!bar) return row;
  const insert = bar.mode === "INSERT";
  return row
    .child(div().id("mdb-tree").size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(bar.tree ? t.foreground : t.muted).when(bar.tree, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(bar.tree ? "Hide files (ctrl-b)" : "Show files (ctrl-b)")
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); act(tab, "tree"); })
      .child(svg(`${ICON}/sidebar.svg`).size(13)))
    .child(svg(`${ICON}/markdown.svg`).size(14).flex_none().text_color(t.dim))
    .child(div().min_w(0).truncate().text_color(t.foreground).font_medium().child(bar.file ?? bar.folder))
    .child(div().flex_1().min_w(0))
    .when(Boolean(bar.status), (el) => el.child(div().flex_none().text_color(bar.status === "Not saved" ? t.blocked : t.dim).child(bar.status)))
    .when(Boolean(bar.mode), (el) => el.child(div().flex_none().px(6).py(1).rounded(4).text_size(10.5).font_semibold()
      .bg(insert ? t.accent : t.raised).text_color(insert ? t.accent_foreground : t.muted).child(bar.mode)))
    .child(div().id("mdb-keys").size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_size(12.5).font_semibold().text_color(bar.keys ? t.foreground : t.muted).when(bar.keys, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Keys (?)")
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); act(tab, "keys"); })
      .child("?"));
}
