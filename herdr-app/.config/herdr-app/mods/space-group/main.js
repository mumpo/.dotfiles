// Puts a space in a group (cmd-g, the space menu's Add/Move to group; props
// { space }, else the shown space), or renames one (props { mode: "rename", group }).
// Typing fuzzy-finds the space's machine's groups; the last row is always
// "+ New group", titled with what was typed (a title that exists joins that group).
// ctrl-n/ctrl-p or ↑/↓ move, Enter picks, Esc leaves. groups.js is a copy of
// mods/spaces-cards/groups.js (run its sync-groups.sh after editing that one).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, spaces, focused, shared, setShared, run, notify, checking } from "herdr";
import * as G from "./groups.js";

const VISIBLE = 8;
const ROW = 30;

// Subsequence match: every query char in order. Higher is better; null is no match.
// Consecutive runs and matches at the start of a word score extra, shorter titles win ties.
function score(query, text) {
  const q = query.toLowerCase(), s = text.toLowerCase();
  let at = 0, total = 0, run = 0;
  for (let i = 0; i < s.length && at < q.length; i++) {
    if (s[i] !== q[at]) { run = 0; continue; }
    run++;
    total += 1 + run * 2 + (i === 0 || /[\s/_-]/.test(s[i - 1]) ? 5 : 0);
    at++;
  }
  return at === q.length ? total - s.length * 0.01 : null;
}

function apply(result) {
  if (!result) return;
  setShared(G.KEY, result.state);
  for (const m of result.moves) run("space.move", m);
}

export default class SpaceGroup extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.renaming = p.mode === "rename";
    this.gid = p.group ?? null;
    this.spaceId = p.space ?? focused()?.space ?? null;
    this.error = null;
    this.at = 0;
    const start = this.renaming ? G.normalize(shared(G.KEY)).groups[this.gid]?.title ?? "" : "";
    this.filter = start;
    this.input = InputState.new({ value: start, placeholder: this.renaming ? "Group title" : "Find or create a group…" });
    if (start) this.input.set_selected_range({ start: 0, end: start.length });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); this.at = 0; this.error = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => { this.submit(); cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    if (!checking() && !this.renaming && !this.space()) {
      notify({ title: "Space groups", body: "Open a space first.", level: "warning" });
      this.close();
    }
  }

  close() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  space() {
    return spaces().find((s) => s.id === this.spaceId) ?? null;
  }

  // The machine's groups matching what's typed, then "+ New group".
  rows() {
    const space = this.space();
    if (!space) return [];
    const groups = G.groupsOn(spaces(), G.normalize(shared(G.KEY)), space.machine ?? null);
    const q = G.clean(this.filter);
    const found = !q ? groups : groups
      .map((g) => ({ g, s: score(q, g.title) }))
      .filter((x) => x.s !== null)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.g);
    return [...found.map((group) => ({ kind: "group", group })), { kind: "new", title: q }];
  }

  submit() {
    if (this.renaming) {
      const r = G.rename(spaces(), shared(G.KEY), this.gid, this.filter);
      if (r.error) { this.error = r.error; return; }
      setShared(G.KEY, r.state);
      return this.close();
    }
    this.choose(this.rows()[this.at]);
  }

  choose(row) {
    if (!row) return;
    const title = row.kind === "group" ? row.group.title : row.title;
    if (!title) return;
    // Its own group gives null: nothing to do but leave.
    apply(G.assign(spaces(), shared(G.KEY), this.spaceId, title));
    this.close();
  }

  row(r, on, current, t) {
    const isNew = r.kind === "new";
    const existing = isNew && r.title ? this.rows().find((x) => x.kind === "group" && G.sameTitle(x.group.title, r.title)) : null;
    const inert = isNew && !r.title;
    return h_flex().id(isNew ? "sg-new" : `sg-${r.group.id}`).mx(4).px(10).h(ROW).flex_none().rounded(7).items_center().gap(8)
      .when(!inert, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.choose(r); cx.notify(); }))
      .when(on, (el) => el.bg(t.hover))
      .child(svg(`mods/workspace-chrome/${isNew ? "plus" : "folder"}.svg`).size(13).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_color(inert ? t.dim : t.foreground)
        .child(isNew ? (r.title ? `New group "${r.title}"` : "New group") : r.group.title))
      .child(div().flex_none().text_size(11.5).text_color(t.dim)
        .child(isNew ? (existing ? `joins "${existing.group.title}"` : inert ? "type a title" : "") : current ? "current" : String(r.group.members.length)));
  }

  render() {
    const t = theme();
    const space = this.space();
    const current = space ? G.groupOf(G.normalize(shared(G.KEY)), space.id) : null;
    const rows = this.renaming ? [] : this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const start = Math.max(0, Math.min(this.at - Math.floor(VISIBLE / 2), rows.length - VISIBLE));
    const shown = rows.slice(start, start + VISIBLE);
    const title = this.renaming ? "Rename group" : current ? "Move to group" : "Add to group";
    return v_flex().id("space-group").track_focus(this.handle).w_full().min_h(0).p(18).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") { cx.stop_propagation(); return this.close(); }
        if (!rows.length) return;
        if (k === "down" || (k === "n" && e.modifiers.control)) this.at = (this.at + 1) % rows.length;
        else if (k === "up" || (k === "p" && e.modifiers.control)) this.at = (this.at + rows.length - 1) % rows.length;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center().gap(8)
        .child(div().flex_none().text_size(15).font_semibold().text_color(t.foreground).child(title))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(this.renaming ? "" : space?.name ?? ""))
        .child(div().id("sg-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(this.error ? t.blocked : t.accent).bg(t.background)
        .child(svg(`mods/workspace-chrome/${this.renaming ? "square-pen" : "search"}.svg`).size(15).text_color(t.dim))
        .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)))
      .when(Boolean(this.error), (el) => el.child(div().px(4).text_size(11.5).text_color(t.blocked).child(this.error)))
      .when(!this.renaming, (el) => el.child(v_flex().id("sg-list").h(VISIBLE * ROW).min_h(0).overflow_hidden()
        .children(shown.map((r, i) => this.row(r, start + i === this.at, r.kind === "group" && r.group.id === current, t)))));
  }
}
