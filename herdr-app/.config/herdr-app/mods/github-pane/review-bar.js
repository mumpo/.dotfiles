// A Review pane's header row: "Review" and its repo folder on the left, the
// view controls on the right (the revisions and sending are in the pane).
// The review publishes what to show in shared "review.bar" by tab and takes
// clicks back from "review.do" ({action, at}).

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { setShared, shared } from "herdr";

const ICON = "mods/review";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const stop = (_e, cx) => cx.stop_propagation();

function act(tab, action) {
  setShared("review.do", { ...(shared("review.do") ?? {}), [tab]: { action, at: Date.now() } });
}

function iconButton(t, id, icon, tip, onClick, { on = false, disabled = false, spin = false } = {}) {
  const glyph = svg(`${ICON}/${icon}.svg`).size(13);
  return div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5)
    .text_color(disabled ? t.dim : on ? t.foreground : t.muted)
    .when(on, (el) => el.bg(t.selected))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(); }))
    .on_mouse_down("left", stop)
    .tooltip(tip)
    .child(spin ? glyph.spin(900) : glyph);
}

// `width`: the header's, to drop the totals, then the labels, when narrow.
export function reviewBar(t, tab, bar, width) {
  const row = h_flex().size_full().px(10).gap(6).items_center().bg(t.chrome).text_size(12).overflow_hidden();
  if (!bar) return row;
  const wide = width >= 1100, narrow = width < 700;
  const go = (action) => () => act(tab, action);
  return row
    .child(svg(`${ICON}/review.svg`).size(14).flex_none().text_color(t.dim))
    .child(div().flex_none().text_color(t.foreground).font_medium().child("Review"))
    .child(div().min_w(0).truncate().text_color(t.dim).child(bar.folder))
    .child(div().flex_1().min_w(0))
    .when(bar.ready && wide, (el) => el.child(h_flex().gap(6).items_center().flex_none().mr(4)
      .child(div().text_color(t.muted).child(plural(bar.files, "file")))
      .child(div().text_color(t.ansi2).child(`+${bar.add}`))
      .child(div().text_color(t.ansi1).child(`−${bar.del}`))))
    .when(bar.files > 0, (el) => el.child(h_flex().gap(8).items_center().flex_none().mr(2)
      .child(div().text_size(11.5).text_color(t.muted).child(narrow ? `${bar.viewed}/${bar.files}` : `${bar.viewed} / ${bar.files} viewed`))
      .when(!narrow, (el) => el.child(div().w(56).h(5).rounded(3).bg(t.border).child(div().h_full().rounded(3).bg(t.ansi2).w(56 * bar.viewed / Math.max(1, bar.files)))))))
    .child(iconButton(t, "rvb-fold", bar.anyOpen ? "fold" : "unfold", bar.anyOpen ? "Collapse all" : "Expand all", go("fold")))
    .child(iconButton(t, "rvb-layout", bar.split ? "unified" : "split", bar.split ? "Unified view" : "Split view", go("layout")))
    .child(iconButton(t, "rvb-refresh", "refresh", "Refresh (r)", go("refresh"), { spin: bar.spinning }))
    .child(div().id("rvb-keys").size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_size(12.5).font_semibold().text_color(bar.keys ? t.foreground : t.muted).when(bar.keys, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Keys (?)")
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); act(tab, "keys"); })
      .child("?"));
}
