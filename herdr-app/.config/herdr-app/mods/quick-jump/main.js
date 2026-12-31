// Quick jump: while open, the sidebar's spaces wear short letter badges (published
// in shared "quickjump", drawn by spaces-cards) and this popup captures the keys.
// Typing a badge jumps to that space; a letter that starts no badge closes it.
// Badges follow the sidebar's order with every space group open (spaces-cards shows
// them open while this is up); jumping into a folded group leaves it open.
// groups.js is a copy of mods/spaces-cards/groups.js (run its sync-groups.sh).

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { props, theme, layout, spaces, run, closeOverlay, shared, setShared } from "herdr";
import * as G from "./groups.js";

// Digits first, then letters: the first nine spaces are 1..9, then a, b, c...
const ALPHABET = "123456789abcdefghijklmnopqrstuvwxyz";
const MODIFIERS = new Set(["shift", "control", "ctrl", "alt", "meta", "cmd", "super", "platform", "function", "capslock"]);

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// One character up to 35 spaces, else two.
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
    // Show the Spaces list, even when the sidebar is hidden; put it back after.
    const side = find(layout(), "sidebar");
    this.restore = { hidden: Boolean(side?.hidden) };
    if (side?.hidden) run("layout.show", { id: "sidebar" });
    this.labels = labels(G.flatten(G.entries(spaces(), G.normalize(shared(G.KEY)))));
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
      const gid = G.groupOf(G.normalize(shared(G.KEY)), exact[0]);
      const opened = gid && G.setCollapsed(shared(G.KEY), gid, false);
      if (opened) setShared(G.KEY, opened.state);
      run("space.select", { id: exact[0] });
      return this.done();
    }
    this.typed = next;
    this.publish();
  }

  async close() {
    if (shared("quickjump")?.overlay === this.given?.overlay) setShared("quickjump", null);
    // Put the sidebar back as it was.
    if (this.restore.hidden) run("layout.hide", { id: "sidebar" });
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
