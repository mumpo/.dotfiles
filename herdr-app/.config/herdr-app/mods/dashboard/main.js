// The Dashboard activity. One mod, many copies: the layout places a block per
// widget ({widget: "<id>", ...job overrides}), one header ({part: "header"}) and,
// outside the activities stack, one background copy ({part: "background"}).
// Each widget copy schedules its own job (kit/runner.js) and renders from the
// job's cache file; the background copy keeps `job.background` jobs polling
// while the Dashboard hasn't been shown.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, layout, nextCommand, props, run, setShared, shared, theme, window } from "herdr";
import { card, message } from "./kit/card.js";
import { jobTerminal } from "./kit/jobs.js";
import { Runner } from "./kit/runner.js";
import { findBody, widgetProps } from "./kit/grid.js";
import * as actions from "./kit/actions.js";
import { DIRECTIONS, focusSlot, focusedWidget, pick, step } from "./kit/focus.js";
import { WIDGETS } from "./widgets/index.js";

// The runtime's toLocaleDateString ignores its options.
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class Dashboard extends View {
  init(p, cx) {
    this.props = p ?? props() ?? {};
    if (this.props.part === "header") return;
    if (this.props.part === "background") {
      if (checking()) return;
      // With the overrides of the block that places each widget, so both copies agree on when.
      const body = findBody(layout());
      for (const widget of Object.values(WIDGETS).filter(w => w.job?.background)) {
        new Runner(widget, widgetProps(body, widget.id) ?? {}).start(cx);
      }
      return;
    }
    this.widget = WIDGETS[this.props.widget] ?? null;
    if (!this.widget) return;
    this.runner = new Runner(this.widget, this.props);
    this.job = this.runner.job;
    this.seenRefreshAll = shared("dashboard.refreshAll") ?? 0;
    this.focus = cx.focus_handle();
    this.slot = `${this.widget.id}-${Math.random().toString(36).slice(2)}`;
    // A view widget draws and keeps its own state; the card only frames it.
    if (this.widget.view) this.child = cx.new(this.widget.view, { ...this.props, slot: this.slot });
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.takeFocus();
        else if (DIRECTIONS.includes(c) && focusedWidget() === this.widget.id) step(this.widget.id, c);
        cx.notify();
      }
    });
    this.runner.start(cx);
  }

  takeFocus() {
    pick(this.widget.id);
    if (this.child) focusSlot(this.slot);
    else this.focus.focus();
  }

  renderHeader() {
    const t = theme();
    const w = window();
    const rail = find(layout(), "activity-bar")?.size?.px ?? 0;
    const inset = w?.platform === "macos" && !w?.fullscreen ? Math.max(16, 76 - rail) : 16;
    const now = new Date();
    const today = `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()]}`;
    return h_flex().id("dashboard-header").size_full().pl(inset).pr(12).gap(10).items_center().bg(t.chrome)
      .border_b(1).border_color(t.border)
      .child(div().font_semibold().text_size(13.5).text_color(t.foreground).child("Dashboard"))
      .child(div().text_size(12.5).text_color(t.muted).child(today))
      .child(div().flex_1())
      .child(div().id("refresh-all").h(26).px(10).flex().items_center().gap(6).rounded(6).cursor_pointer()
        .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(() => setShared("dashboard.refreshAll", Date.now()))
        .child(svg("mods/dashboard/icons/refresh.svg").size(13)).child("Refresh all"));
  }

  render(cx) {
    const t = theme();
    if (this.props.part === "header") return this.renderHeader();
    if (this.props.part === "background") return div();
    if (!this.widget) return div().size_full().child(message(t, `Unknown widget "${this.props.widget}"`, t.blocked));
    // The focused widget takes the keyboard when it becomes the one (ctrl+h/j/k/l), and from
    // the terminal when the activity bar brings us up. Focus can't change during render, so
    // it happens in a task right after.
    const focused = focusedWidget() === this.widget.id;
    const active = focused && shared("activity.current") === "dashboard";
    if (active && !this.wasActive && !checking()) cx.spawn(async () => this.takeFocus());
    this.wasActive = active;
    const refreshAll = shared("dashboard.refreshAll") ?? 0;
    if (refreshAll > this.seenRefreshAll) {
      this.seenRefreshAll = refreshAll;
      cx.spawn(async (cx) => this.runner.tick(cx, true));
    }
    const id = this.widget.id;
    const state = this.runner.state;
    const terminal = this.job?.kind === "claude" ? jobTerminal(id) : null;
    let body = this.child ?? null;
    if (!body && state?.data != null) {
      try {
        body = this.widget.render(state.data, { t, props: this.props, actions, cx });
      } catch (e) {
        body = message(t, `Render failed: ${e?.message ?? e}`, t.blocked);
      }
    }
    // A press anywhere in the widget picks it; a view widget's own controls take the keyboard
    // themselves, so the pick mustn't take it from them on the next render.
    return div().id(`widget-${id}`).size_full().track_focus(this.focus)
      .on_mouse_down("left", () => {
        this.wasActive = shared("activity.current") === "dashboard";
        pick(id);
        if (!this.child) this.focus.focus();
      })
      .child(card(t, {
      id, title: this.props.title ?? this.widget.title, icon: this.widget.icon, focused,
      state, running: this.runner.running(), offline: this.runner.offline, peek: Boolean(terminal), body,
      onRefresh: this.job ? (cx) => this.runner.tick(cx, true) : null,
      onPeek: () => run("terminal.peek", { terminal }),
    }));
  }
}
