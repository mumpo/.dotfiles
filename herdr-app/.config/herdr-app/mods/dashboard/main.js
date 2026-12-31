// The Dashboard activity. One mod, many copies: the layout places a block per
// widget ({widget: "<id>", ...job overrides}) and one header ({part: "header"}).
// Each widget copy schedules its own job and renders from the job's cache file.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, exec, layout, nextCommand, props, run, setShared, shared, theme, watchFolder, window } from "herdr";
import { card, message } from "./kit/card.js";
import { STATE, jobFor, jobTerminal, readRun, readState, runJob } from "./kit/jobs.js";
import { isDue, parseDuration } from "./kit/schedule.js";
import * as actions from "./kit/actions.js";
import { DIRECTIONS, focusSlot, focusedWidget, pick, step } from "./kit/focus.js";
import { WIDGETS } from "./widgets/index.js";

const TICK = 30_000;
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

// A widget's badge counts towards the Dashboard icon in the activity bar.
function publishBadge(id, value) {
  const all = shared("activity.badges") ?? {};
  const mine = all.dashboard ?? {};
  if ((mine[id] ?? null) === (value ?? null)) return;
  setShared("activity.badges", { ...all, dashboard: { ...mine, [id]: value ?? null } });
}

export default class Dashboard extends View {
  init(p, cx) {
    this.props = p ?? props() ?? {};
    if (this.props.part === "header") return;
    this.widget = WIDGETS[this.props.widget] ?? null;
    if (!this.widget) return;
    this.job = jobFor(this.widget, this.props);
    this.state = null;
    this.inFlight = null;
    this.busySince = null;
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
    if (!this.job) return;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", STATE()]);
      await this.load();
      cx.notify();
      this.tick(cx, false);
      for (;;) {
        const changed = await watchFolder(STATE());
        if (changed.some(path => path === STATE() || path.includes(`/${this.widget.id}.`))) {
          await this.load();
          cx.notify();
        }
      }
    });
    cx.timer.every(TICK, (cx) => this.tick(cx, false));
  }

  takeFocus() {
    pick(this.widget.id);
    if (this.child) focusSlot(this.slot);
    else this.focus.focus();
  }

  async load() {
    this.state = await readState(this.widget.id);
    this.inFlight = this.job ? await readRun(this.widget.id, this.job) : null;
    if (this.widget.badge) publishBadge(this.widget.id, this.state?.data ? this.widget.badge(this.state.data) : null);
  }

  // A reload can stop the task that would clear busySince, so it expires with the job's timeout.
  running() {
    const busy = this.busySince != null && Date.now() - this.busySince < parseDuration(this.job.timeout);
    return busy || Boolean(this.inFlight) || (this.job?.kind === "claude" && Boolean(jobTerminal(this.widget.id)));
  }

  tick(cx, force) {
    if (!this.job || this.running()) return;
    if (!force) {
      if (this.job.whenHidden === "pause" && window() && !window().visible) return;
      if (!isDue(this.job, this.state, Date.now())) return;
    }
    this.busySince = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await runJob(this.widget.id, this.job);
      } catch (e) {
        this.state = { ...(this.state ?? {}), ok: false, error: String(e?.message ?? e), failed_at: Date.now() };
      }
      this.busySince = null;
      await this.load().catch(() => {});
      cx.notify();
    });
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
      cx.spawn(async (cx) => this.tick(cx, true));
    }
    const id = this.widget.id;
    const terminal = this.job?.kind === "claude" ? jobTerminal(id) : null;
    let body = this.child ?? null;
    if (!body && this.state?.data != null) {
      try {
        body = this.widget.render(this.state.data, { t, props: this.props, actions, cx });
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
      state: this.state, running: this.running(), peek: Boolean(terminal), body,
      onRefresh: this.job ? (cx) => this.tick(cx, true) : null,
      onPeek: () => run("terminal.peek", { terminal }),
    }));
  }
}
