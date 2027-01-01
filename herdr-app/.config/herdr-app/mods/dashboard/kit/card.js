// The frame every widget sits in: a header (icon, title, freshness, refresh,
// peek at a running LLM job) over the widget's own body, with the loading,
// empty and error states drawn the same way everywhere.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

export function ago(ms) {
  if (ms == null) return "never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function iconButton(t, id, icon, label, action) {
  return div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
    .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(label)
    .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
    .child(svg(icon).size(13));
}

export function message(t, text, color) {
  return div().p(14).text_size(12.5).text_color(color ?? t.dim).child(text);
}

// state: the cache file (or null before the first run); running: a run is in flight.
// offline: the last run was skipped for want of a network (the data is as it was).
// focused: the widget with the keyboard, its body outlined in the accent.
export function card(t, { id, title, icon, state, running, offline, peek, focused, onRefresh, onPeek, body }) {
  const failed = state && state.ok === false;
  const status = running
    ? h_flex().gap(5).items_center().text_color(t.working)
      .child(svg("mods/dashboard/icons/spinner.svg").size(11).spin(900)).child("Updating")
    : offline
      ? div().id(`${id}-offline`).text_color(t.dim).tooltip(`Updated ${ago(state?.fetched_at)}`).child("Offline")
    : failed
      ? h_flex().gap(5).items_center().text_color(t.blocked).tooltip(state.error ?? "failed")
        .child(svg("mods/dashboard/icons/alert.svg").size(11)).child(`Failed ${ago(state.failed_at)}`)
      : div().text_color(t.dim).child(state ? ago(state.fetched_at) : "");
  const header = h_flex().h(36).flex_none().px(4).gap(8).items_center()
    .when(Boolean(icon), el => el.child(svg(icon).size(14).text_color(t.muted)))
    .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(13).text_color(t.foreground).child(title))
    .child(status.text_size(11.5))
    .when(Boolean(peek), el => el.child(iconButton(t, `${id}-peek`, "mods/dashboard/icons/terminal.svg", "Watch the run", onPeek)))
    .when(!running && Boolean(onRefresh), el => el.child(iconButton(t, `${id}-refresh`, "mods/dashboard/icons/refresh.svg", "Refresh", onRefresh)));
  // body: the widget's render of its data, or a view widget's own entity.
  const content = body != null
    ? body
    : failed
      ? message(t, state.error, t.blocked)
      : message(t, running ? "Loading…" : "No data yet");
  // The header sits bare on the dashboard's own chrome; only the body is a framed surface.
  return v_flex().id(`card-${id}`).size_full()
    .child(header)
    .child(div().id(`${id}-body`).flex_1().min_h(0).bg(t.background).border(1).border_color(focused ? t.accent : t.border).rounded(8)
      .overflow_hidden().overflow_y_scrollbar().child(content));
}
