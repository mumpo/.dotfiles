// Quick jump: while open, the sidebar's tabs wear short letter badges (published
// in shared "quickjump", drawn by spaces-nums) and this popup captures the keys.
// Typing a badge jumps to that tab; a letter that starts no badge closes it.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, theme, layout, spaces, run, closeOverlay, shared, setShared } from "herdr";

// Home row first: the easiest letters go to the first tabs.
const ALPHABET = "asdfghjklqwertyuiopzxcvbnm";
const MODIFIERS = new Set(["shift", "control", "ctrl", "alt", "meta", "cmd", "super", "platform", "function", "capslock"]);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Tabs in the order the Spaces list draws them (this computer first, then
// machines by name; settled tabs hidden unless selected), as pane-nav steps them.
function visibleTabs() {
  const all = spaces();
  const machines = [null, ...[...new Set(all.map((s) => s.machine).filter(Boolean))].sort()];
  return machines.flatMap((m) => all.filter((s) => (s.machine ?? null) === m)
    .flatMap((s) => (s.tabs ?? []).filter((c) => !c.settled || c.active)));
}

// One letter up to 26 tabs, else two.
function labels(tabs) {
  const out = {};
  const A = ALPHABET.length;
  tabs.forEach((c, i) => {
    out[c.id] = tabs.length <= A ? ALPHABET[i] : ALPHABET[Math.floor(i / A) % A] + ALPHABET[i % A];
  });
  return out;
}

export default class QuickJump extends View {
  init(_props, _cx) {
    this.given = props() ?? {};
    this.typed = "";
    this.handle = _cx.focus_handle();
    this.handle.focus();
    // Show the Spaces list, even when the sidebar is hidden or on Agents; put it back after.
    const root = layout();
    const body = find(root, "sidebar-body"), side = find(root, "sidebar");
    this.restore = { tab: body?.active, hidden: Boolean(side?.hidden) };
    if (body && body.active !== "spaces") run("layout.select", { stack: "sidebar-body", child: "spaces" });
    if (side?.hidden) run("layout.show", { id: "sidebar" });
    this.labels = labels(visibleTabs());
    this.publish();
  }

  publish() {
    setShared("quickjump", { overlay: this.given.overlay, labels: this.labels, typed: this.typed });
  }

  done() {
    closeOverlay(this.given.overlay);
  }

  key(e) {
    const k = e.key;
    if (MODIFIERS.has(k)) return;
    const m = e.modifiers ?? {};
    if (k === "escape" || m.control || m.alt || m.platform || m.command || k.length !== 1) return this.done();
    const next = this.typed + k.toLowerCase();
    const hits = Object.entries(this.labels).filter(([, l]) => l.startsWith(next));
    if (!hits.length) return this.done();
    const exact = hits.find(([, l]) => l === next);
    if (exact) {
      run("tab.select", { id: exact[0] });
      return this.done();
    }
    this.typed = next;
    this.publish();
  }

  async close() {
    if (shared("quickjump")?.overlay === this.given?.overlay) setShared("quickjump", null);
    // Put the sidebar back as it was.
    if (this.restore.hidden) run("layout.hide", { id: "sidebar" });
    if (this.restore.tab && this.restore.tab !== "spaces") run("layout.select", { stack: "sidebar-body", child: this.restore.tab });
  }

  render() {
    const t = theme();
    return h_flex().id("quick-jump").size_full().px(14).gap(8).items_center().bg(t.popover).text_size(13).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => { cx.stop_propagation(); this.key(e); cx.notify(); })
      .child(div().text_color(t.dim).child("Jump to"))
      .child(div().font_semibold().child(this.typed || "…"))
      .child(div().flex_1())
      .child(div().text_size(11).text_color(t.dim).child("esc"));
  }
}
