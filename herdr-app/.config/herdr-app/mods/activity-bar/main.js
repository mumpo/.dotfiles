// The activity bar: the far-left rail that switches the whole window between
// activities (Spaces, Dashboard), each a child of the layout's "activities" stack.

import { View, div, svg } from "gpui-kit";
import { v_flex } from "gpui-base";
import { agents, checking, focused, layout, nextCommand, run, setShared, shared, spaces, theme, window } from "herdr";
import { ACTIVITIES, STACK } from "./activities.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export function currentActivity() {
  const active = find(layout(), STACK)?.active;
  return ACTIVITIES.find(a => a.child === active) ?? ACTIVITIES[0];
}

// Spaces gets the keyboard back on the pane it had; other activities take it
// themselves when they see `activity.current` change.
export function selectActivity(id) {
  const from = currentActivity();
  const to = ACTIVITIES.find(a => a.id === id);
  if (!to || to.id === from.id) return;
  if (from.id === "spaces") setShared("activity.lastPane", focused()?.pane ?? null);
  run("layout.select", { stack: STACK, child: to.child });
  setShared("activity.current", to.id);
  if (to.id === "spaces") {
    const pane = shared("activity.lastPane");
    if (pane) run("pane.focus", { pane });
  }
}

function cycle() {
  const i = ACTIVITIES.findIndex(a => a.id === currentActivity().id);
  selectActivity(ACTIVITIES[(i + 1) % ACTIVITIES.length].id);
}

function badge(t, { value, color }) {
  const count = typeof value === "number";
  return div().absolute().top(count ? 0 : 3).right(count ? -2 : 3)
    .when(count, el => el.min_w(14).h(14).px(3).rounded_full().bg(color).text_color(t.accent_foreground)
      .text_size(9.5).font_semibold().flex().items_center().justify_center().child(value > 99 ? "99+" : String(value)))
    .when(!count, el => el.size(7).rounded_full().bg(color));
}

// Everything that works for the person: terminal agents, and chat tabs, which have no
// terminal and publish their own status in shared "chat.status" (keyed by tab).
function agentSources() {
  const out = new Map();
  for (const a of agents()) out.set(`t:${a.address}`, { status: a.status, tab: a.tab, pane: a.pane });
  const chat = shared("chat.status") ?? {};
  for (const s of spaces()) for (const tab of s.tabs ?? []) {
    if (tab.id in chat) out.set(`c:${tab.id}`, { status: chat[tab.id] ?? "idle", tab: tab.id, pane: null });
  }
  return out;
}

// Herdr counts the active tab as looked at even while another activity covers it,
// so "seen" here also needs the Spaces activity shown and that agent focused.
function looking(source) {
  const w = window();
  if (currentActivity().id !== "spaces" || (w && (!w.active || !w.visible))) return false;
  const f = focused();
  return source.pane ? f?.pane === source.pane : f?.tab === source.tab;
}

// Every source badging an activity: numbers add up, `true` alone shows a dot.
function badgeFor(t, id, unseen) {
  if (id === "spaces") {
    const waiting = Object.values(unseen);
    if (!waiting.length) return null;
    return { value: waiting.length, color: waiting.some(u => u.status === "blocked") ? t.blocked : t.done };
  }
  const sources = Object.values(shared("activity.badges")?.[id] ?? {});
  const total = sources.reduce((sum, v) => sum + (typeof v === "number" ? v : 0), 0);
  const value = total || (sources.some(v => v === true) ? true : null);
  return value ? { value, color: t.accent } : null;
}

function button(t, id, icon, label, on, action, mark) {
  return div().id(id).relative().size(32).flex_none().flex().items_center().justify_center().rounded(8).cursor_pointer()
    .bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
    .when(!on, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
    .tooltip(label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click(action)
    .child(svg(icon).size(17))
    .when(Boolean(mark), el => el.child(badge(t, mark)));
}

export default class ActivityBar extends View {
  init(_props, cx) {
    // key -> {status: "blocked" | "done", tab}: agents that blocked or finished and
    // haven't been looked at since. Kept across restarts.
    this.unseen = {};
    this.last = new Map();
    try { this.unseen = JSON.parse(localStorage.getItem("unseen") ?? "{}"); } catch { this.unseen = {}; }
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        // "activity-bar.2" picks by position in the bar, "activity-bar.dashboard" by id.
        if (command === "next") cycle();
        else if (/^\d+$/.test(command)) selectActivity(ACTIVITIES[Number(command) - 1]?.id);
        else selectActivity(command);
        cx.notify();
      }
    });
  }

  // Runs on every render: agents, focus and shared state changing are what re-render us.
  track() {
    let changed = false;
    const now = agentSources();
    for (const [key, source] of now) {
      const before = this.last.get(key);
      const finished = source.status === "done" || (before === "working" && (source.status === "idle" || source.status === "done"));
      if (before !== source.status && (source.status === "blocked" || finished)) {
        this.unseen[key] = { status: source.status === "blocked" ? "blocked" : "done", tab: source.tab };
        changed = true;
      } else if (this.unseen[key]?.status === "blocked" && before === "blocked" && source.status === "working") {
        // Answered elsewhere (another client): it counts again once it finishes.
        delete this.unseen[key];
        changed = true;
      }
      if (this.unseen[key] && looking(source)) {
        delete this.unseen[key];
        changed = true;
      }
    }
    for (const key of Object.keys(this.unseen)) {
      if (!now.has(key)) { delete this.unseen[key]; changed = true; }
    }
    this.last = new Map([...now].map(([key, source]) => [key, source.status]));
    return changed;
  }

  render(cx) {
    const t = theme();
    if (!checking() && this.track()) {
      const saved = JSON.stringify(this.unseen);
      cx.spawn(async () => localStorage.setItem("unseen", saved));
    }
    const active = currentActivity().id;
    // macOS draws the traffic lights over the rail's top; leave them their row.
    const top = window()?.platform === "macos" && !window()?.fullscreen ? 44 : 10;
    return v_flex().size_full().bg(t.chrome).border_r(1).border_color(t.border).items_center().pt(top).gap(6)
      .children(ACTIVITIES.map(a => button(t, `activity-${a.id}`, a.icon, a.title, a.id === active,
        () => selectActivity(a.id), badgeFor(t, a.id, this.unseen))));
  }
}
