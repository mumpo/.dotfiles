// Clone a GitHub repo into ~/dev/<owner>/<repo> and open a space there.
// Step 1: pick the owner (user or org). Step 2: fuzzy-search that owner's repos.
// Already cloned repos just open. Backspace on an empty search goes back to the owner step.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { openOverlay, run, exec, home, theme, props, closeOverlay, notify } from "herdr";

const ROOT = "dev";
const VISIBLE = 10;
const ROW = 30;
const LIMIT = 1000;

// Subsequence match: every query char in order. Higher is better; null is no match.
function score(query, text) {
  const q = query.toLowerCase(), s = text.toLowerCase();
  let at = 0, total = 0, run = 0;
  for (let i = 0; i < s.length && at < q.length; i++) {
    if (s[i] !== q[at]) { run = 0; continue; }
    run++;
    total += 1 + run * 2 + (i === 0 || s[i - 1] === "-" ? 5 : 0);
    at++;
  }
  return at === q.length ? total - s.length * 0.01 : null;
}

export default class ProjectClone extends View {
  init(_props, cx) {
    this.owner = null; // null → owner step
    this.filter = "";
    this.at = 0;
    this.owners = []; // known ~/dev/<owner> folders
    this.repos = [];
    this.cloned = new Set();
    this.loading = false;
    this.error = null;
    this.busy = null; // "owner/repo" being cloned
    this.cx = cx;
    // One input per step so each keeps its own placeholder and text
    this.ownerInput = this.makeInput("GitHub owner (user or org)…");
    this.repoInput = this.makeInput("Search repos…");
    this.input = this.ownerInput;
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      try {
        const base = `${home()}/${ROOT}`;
        const r = await exec("find", [base, "-mindepth", "1", "-maxdepth", "1", "-type", "d"]);
        if (r.code === 0) {
          this.owners = r.stdout.split("\n").filter(Boolean).map((p) => p.slice(base.length + 1)).sort();
        }
      } catch {}
      cx.notify();
    });
  }

  makeInput(placeholder) {
    const input = InputState.new({ placeholder });
    input.on("change", (_e, cx) => {
      this.filter = input.value();
      this.at = 0;
      cx.notify();
    });
    input.on("submit", () => this.submit());
    return input;
  }

  close() {
    closeOverlay(props().overlay);
  }

  rows() {
    const list = this.owner === null ? this.owners : this.repos;
    if (!this.filter) return list;
    return list
      .map((x) => ({ x, s: score(this.filter, this.owner === null ? x : x.name) }))
      .filter((r) => r.s !== null)
      .sort((a, b) => b.s - a.s)
      .map((r) => r.x);
  }

  dir(owner, repo) {
    return `${home()}/${ROOT}/${owner}/${repo}`;
  }

  submit() {
    if (this.busy) return;
    if (this.owner === null) {
      // A highlighted known owner wins; otherwise take what was typed as a new owner
      const typed = this.filter.trim();
      this.pickOwner(this.rows()[this.at] ?? typed);
    } else {
      this.go(this.rows()[this.at]);
    }
  }

  pickOwner(owner) {
    if (!owner) return;
    this.owner = owner;
    this.filter = "";
    this.at = 0;
    this.repos = [];
    this.error = null;
    this.loading = true;
    this.repoInput.set_value("");
    this.input = this.repoInput;
    this.refocus();
    this.load(owner);
  }

  back() {
    this.owner = null;
    this.filter = "";
    this.at = 0;
    this.error = null;
    this.ownerInput.set_value("");
    this.input = this.ownerInput;
    this.refocus();
  }

  // The swapped-in Input isn't mounted until the next render, so focus now and again right after
  refocus() {
    const input = this.input;
    this.cx.notify();
    input.focus();
    this.cx.timer.after(0, () => input.focus());
    this.cx.timer.after(80, () => input.focus());
    this.cx.timer.after(300, () => input.focus());
  }

  load(owner) {
    return exec("gh", ["repo", "list", owner, "--limit", String(LIMIT), "--json", "name,description,isArchived"], { timeout: 60000 })
      .then(async (r) => {
        if (this.owner !== owner) return;
        if (r.code !== 0) throw new Error(r.stderr.trim() || "gh repo list failed");
        this.repos = JSON.parse(r.stdout).sort((a, b) => a.name.localeCompare(b.name));
        const f = await exec("find", [`${home()}/${ROOT}/${owner}`, "-mindepth", "1", "-maxdepth", "1", "-type", "d"]).catch(() => null);
        this.cloned = new Set((f?.code === 0 ? f.stdout.split("\n").filter(Boolean) : []).map((p) => p.split("/").pop()));
      })
      .catch((e) => { if (this.owner === owner) this.error = String(e.message ?? e); })
      .finally(() => { if (this.owner === owner) this.loading = false; this.refocus(); });
  }

  async go(repo) {
    if (!repo) return;
    const owner = this.owner;
    const dir = this.dir(owner, repo.name);
    if (!this.cloned.has(repo.name)) {
      this.busy = `${owner}/${repo.name}`;
      try {
        const r = await exec("gh", ["repo", "clone", `${owner}/${repo.name}`, dir], { timeout: 600000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || "clone failed");
      } catch (e) {
        this.busy = null;
        this.error = String(e.message ?? e);
        notify({ title: `Clone failed: ${owner}/${repo.name}`, body: this.error, level: "error" });
        return;
      }
    }
    this.close();
    openOverlay({mod: "chat-space", kind: "window", width: 2, height: 2, frame: "none", props: {folder: dir}});
  }

  render() {
    const t = theme();
    const rows = this.rows();
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const start = Math.max(0, Math.min(this.at - Math.floor(VISIBLE / 2), rows.length - VISIBLE));
    const shown = rows.slice(start, start + VISIBLE);
    const ownerStep = this.owner === null;
    const empty = this.busy ? `Cloning ${this.busy}…`
      : this.error ? this.error
      : this.loading ? "Loading…"
      : ownerStep ? (this.filter ? `Enter to use “${this.filter.trim()}”` : "Type a GitHub owner")
      : "No match";

    return v_flex()
      .id("project-clone")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(18)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if (k === "backspace" && !this.filter && !ownerStep && !this.busy) { this.back(); cx.stop_propagation(); return cx.notify(); }
        if (!rows.length) return;
        if (k === "down" || (k === "n" && e.modifiers.control)) this.at = (this.at + 1) % rows.length;
        else if (k === "up" || (k === "p" && e.modifiers.control)) this.at = (this.at + rows.length - 1) % rows.length;
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground)
          .child(ownerStep ? "Clone project" : `Clone project · ${this.owner}`))
        .child(div().id("pc-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => this.close()).child("Esc")))
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex().id("pc-list").h(VISIBLE * ROW).min_h(0).overflow_hidden()
          .children(shown.map((x, i) => {
            const name = ownerStep ? x : x.name;
            const on = start + i === this.at;
            const have = !ownerStep && this.cloned.has(x.name);
            return h_flex()
              .id(`pc-${name}`)
              .mx(4)
              .px(10)
              .h(ROW)
              .flex_none()
              .rounded(7)
              .items_center()
              .gap(8)
              .cursor_pointer()
              .when(on, (el) => el.bg(t.hover))
              .hover((s) => s.bg(t.hover))
              .on_click(() => (ownerStep ? this.pickOwner(x) : this.go(x)))
              .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(t.dim))
              .child(div().flex_none().truncate().text_color(t.foreground).child(name))
              .child(div().flex_1().truncate().text_size(11.5).text_color(t.dim).child(ownerStep ? "" : x.description ?? ""))
              .when(have, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("cloned")))
              .when(!ownerStep && x.isArchived, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("archived")));
          })),
      )
      .when(!rows.length || this.busy || this.error, (el) => el.child(div().px(10).text_color(this.error ? t.accent : t.dim).child(empty)));
  }
}
