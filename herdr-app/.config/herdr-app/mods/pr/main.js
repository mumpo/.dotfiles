import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Popover } from "gpui-base";
import { exec, spaces, panes, focused, theme, checking, appHome, shared } from "herdr";
import * as fs from "fs/promises";

const ICON = "mods/pr";
const avatarCache = globalThis[Symbol.for("herdr.pr.avatars")] ??= new Map();

function timeAgo(dateStr) {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  // A mod pane has no folder of its own; a chat publishes its live one (it moves into worktrees), a review its repo.
  const chat = pane && !pane.terminal ? (shared("chat.cwd")?.[pane.tab] ?? shared("review.root")?.[pane.tab] ?? shared("markdown.root")?.[pane.tab]) : null;
  return { cwd: chat || pane?.cwd || f?.cwd || space?.folder, on };
}

const locKey = () => JSON.stringify(location());

const MERGE_LABEL = "Squash and merge";

function mergePresentation(state, mergeStateStatus, reviewDecision) {
  if (state === "MERGED" || state === "CLOSED") return null;
  const blocked = (label, hint) => ({ label, hint, enabled: false });
  if (state === "DRAFT") return blocked("Draft", "Mark the pull request as ready for review before merging.");
  if (reviewDecision === "CHANGES_REQUESTED") return blocked("Changes requested", "A reviewer requested changes before this can be merged.");
  if (reviewDecision === "REVIEW_REQUIRED") return blocked("Approval required", "At least one approving review is required to merge.");
  switch (mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
      return { label: MERGE_LABEL, hint: null, enabled: true };
    case "DIRTY": return blocked("Conflicts", "Resolve the conflicts with the base branch before merging.");
    case "BEHIND": return blocked("Behind base branch", "Update the branch with the latest changes from the base branch.");
    case "BLOCKED": return blocked("Merge blocked", "Branch protection rules are blocking this merge.");
    case "UNSTABLE": return blocked("Checks failed", "Some checks were not successful.");
    default: return blocked("Checking…", "GitHub is still computing the merge status.");
  }
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED"]);
const CHECK_ORDER = { fail: 0, running: 1, pending: 2, pass: 3, skip: 4 };

// statusCheckRollup mixes Actions/App check runs (status + conclusion) with commit statuses (state).
function checkOutcome(c) {
  if (c.__typename === "StatusContext") {
    if (c.state === "SUCCESS") return "pass";
    if (FAILED.has(c.state)) return "fail";
    return "running";
  }
  if (c.status === "IN_PROGRESS") return "running";
  if (c.status !== "COMPLETED") return "pending";
  if (c.conclusion === "SUCCESS") return "pass";
  if (FAILED.has(c.conclusion)) return "fail";
  return "skip";
}

// A workflow triggered by several PR events reports one run per event: keep the latest of each.
function parseChecks(rollup) {
  const latest = new Map();
  for (const c of rollup ?? []) {
    const key = `${c.workflowName ?? ""}\0${c.__typename === "StatusContext" ? c.context : c.name}`;
    const prev = latest.get(key);
    if (!prev || (c.startedAt ?? "") > (prev.startedAt ?? "")) latest.set(key, c);
  }
  return [...latest.values()].map(c => ({
    name: c.__typename === "StatusContext" ? c.context : c.name,
    workflow: c.workflowName || null,
    outcome: checkOutcome(c),
    url: c.detailsUrl || c.targetUrl || null,
    startedAt: c.startedAt && !c.startedAt.startsWith("0001") ? c.startedAt : null,
    completedAt: c.completedAt && !c.completedAt.startsWith("0001") ? c.completedAt : null,
  })).sort((a, b) => CHECK_ORDER[a.outcome] - CHECK_ORDER[b.outcome]
    || (a.workflow ?? "").localeCompare(b.workflow ?? "") || a.name.localeCompare(b.name));
}

function duration(start, end) {
  if (!start) return "";
  const secs = Math.max(0, Math.round(((end ? new Date(end) : new Date()) - new Date(start)) / 1000));
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  if (m < 60) return `${m}m ${secs % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const isDark = hex => {
  const n = parseInt(hex.slice(1, 7), 16);
  return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 128;
};

export default class PR extends View {
  init(_props, cx) {
    if (checking()) return;
    this.pr = undefined;
    this.busy = null;
    this.menuOpen = false;
    this.showSkipped = false;
    this.contextKey = null;
    this.lastRefresh = 0;
    cx.timer.every(10000, cx => {
      const live = this.pr?.checks?.some(c => c.outcome === "running" || c.outcome === "pending");
      if (live || Date.now() - this.lastRefresh >= 30000) this.refresh(cx);
    });
    this.refresh(cx);
  }

  async loadAvatar(login, cx) {
    if (avatarCache.has(login)) return;
    avatarCache.set(login, "loading");
    const dir = `${appHome()}/mods/pr/avatars`;
    const dest = `${dir}/${login}.png`;
    try {
      if (!(await fs.exists(dest))) {
        await fs.mkdir(dir, { recursive: true });
        const result = await exec("curl", ["-fsSL", "-o", dest, `https://avatars.githubusercontent.com/${login}?s=40`], { timeout: 10000 });
        if (result?.code !== 0) throw new Error(result?.stderr || "curl failed");
      }
      avatarCache.set(login, "done");
      cx.notify();
    } catch (e) {
      console.log(`pr: avatar for ${login} failed: ${e?.message ?? e}`);
      avatarCache.delete(login);
    }
  }

  act(cx, args, busyLabel) {
    if (this.busy) return;
    this.busy = busyLabel;
    this.menuOpen = false;
    cx.notify();
    const { cwd, on } = location();
    cx.spawn(async cx => {
      await exec("gh", args, { cwd, on, timeout: 60000 }).catch(() => null);
      this.busy = null;
      this.refresh(cx);
    });
  }

  refresh(cx) {
    this.contextKey = locKey();
    this.lastRefresh = Date.now();
    const loc = location();
    if (!loc.cwd) { this.pr = null; return; }
    cx.spawn(async cx => {
      const { cwd, on } = loc;
      const out = await exec("gh", ["pr", "view", "--json", "number,title,state,url,author,updatedAt,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup"], { cwd, on, timeout: 15000 }).catch(() => null);
      if (out?.code === 0) {
        try {
          const info = JSON.parse(out.stdout);
          let state = info.isDraft ? "DRAFT" : info.state;
          if (state === "OPEN" && info.mergeable === "CONFLICTING") state = "CONFLICT";
          this.pr = {
            number: info.number, title: info.title, state,
            url: info.url, author: info.author?.login ?? "?", updatedAt: info.updatedAt,
            mergeStateStatus: info.mergeStateStatus, reviewDecision: info.reviewDecision,
            checks: parseChecks(info.statusCheckRollup),
          };
          cx.spawn(async cx => { await this.loadAvatar(this.pr.author, cx); });
        } catch { this.pr = null; }
      } else {
        this.pr = null;
      }
      cx.notify();
    });
  }

  render(cx) {
    if (locKey() !== this.contextKey) this.refresh(cx);
    const t = theme();
    const stop = (_e, cx) => cx.stop_propagation();

    const pillStyle = state => {
      if (state === "OPEN")     return { bg: t.ansi2.slice(0, 7) + "33", fg: t.ansi2, icon: "open" };
      if (state === "DRAFT")    return { bg: t.muted.slice(0, 7) + "26", fg: t.muted, icon: "draft" };
      if (state === "MERGED")   return { bg: t.ansi5.slice(0, 7) + "33", fg: t.ansi5, icon: "merged" };
      if (state === "CLOSED")   return { bg: t.ansi1.slice(0, 7) + "33", fg: t.ansi1, icon: "closed" };
      if (state === "CONFLICT") return { bg: t.ansi3.slice(0, 7) + "33", fg: t.ansi3, icon: "conflict" };
      return { bg: t.raised, fg: t.dim, icon: "open" };
    };
    const pillLabel = state => ({ OPEN: "Open", DRAFT: "Draft", MERGED: "Merged", CLOSED: "Closed", CONFLICT: "Conflict" }[state] ?? state);

    let content;

    if (this.pr === undefined) {
      content = v_flex().flex_1().p(14)
        .child(div().text_size(12.5).text_color(t.dim).child("Loading…"));
    } else if (!this.pr) {
      content = v_flex().flex_1().p(14).gap(4)
        .child(div().text_size(12.5).text_color(t.muted).child("On the default branch"))
        .child(div().text_size(11.5).text_color(t.dim).child("Switch to a feature branch before creating a pull request."));
    } else {
      const { number, title, state, url, author, updatedAt, mergeStateStatus, reviewDecision } = this.pr;
      const pill = pillStyle(state);
      const avatarReady = avatarCache.get(author) === "done";

      const merge = mergePresentation(state, mergeStateStatus, reviewDecision);
      let mergeButton = null;
      if (merge) {
        const dark = isDark(t.background);
        const green = dark ? "#238636" : "#1f883d";
        const faded = dark ? "#105823" : "#95d8a6";
        const canMerge = merge.enabled && !this.busy;
        const mergeNow = cx => this.act(cx, ["pr", "merge", "--squash"], "Merging…");
        const closePr = cx => this.act(cx, ["pr", "close"], "Closing…");
        const item = (id, icon, label, color, enabled, action) =>
          h_flex().id(id).h(32).px(10).gap(8).items_center().rounded(6).text_size(12.5)
            .text_color(enabled ? color : t.dim)
            .when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
            .child(svg(`${ICON}/${icon}.svg`).size(14).flex_none())
            .child(label);

        mergeButton = h_flex().self_start().h(28).mt(4).rounded(8).bg(green)
          .child(h_flex().id("pr-merge").min_w(0).h_full().px(12).gap(6).items_center().rounded_l(8)
            .bg(canMerge ? green : faded).text_color("#ffffff").text_size(12.5).font_medium()
            .when(!!merge.hint && !this.busy, el => el.tooltip(merge.hint))
            .on_mouse_down("left", stop)
            .when(canMerge, el => el.cursor_pointer().on_click((_e, cx) => { cx.stop_propagation(); mergeNow(cx); }))
            .child(svg(`${ICON}/merged.svg`).size(14).flex_none())
            .child(div().truncate().child(this.busy ?? merge.label)))
          .child(Popover.new("pr-merge-options").open(this.menuOpen).anchor("bottom_right")
            .on_open_change((open, cx) => { this.menuOpen = open && !this.busy; cx.notify(); })
            .trigger(div().id("pr-merge-options-trigger").w(28).h(28).rounded_r(8).flex().items_center().justify_center()
              .border_l(1).border_color("#ffffff33").text_color("#ffffff").cursor_pointer()
              .child(svg(`${ICON}/chevron-down.svg`).size(14)))
            .content(v_flex().w(220).p(4).gap(4).rounded(10).border_1().border_color(t.border).bg(t.popover).text_color(t.foreground)
              .on_mouse_down("left", stop)
              .child(item("pr-menu-merge", "merged", MERGE_LABEL, t.foreground, canMerge, mergeNow))
              .child(div().h(1).mx(4).bg(t.border))
              .child(item("pr-menu-close", "closed", "Close PR", t.ansi1, !this.busy, closePr))));
      }

      const checks = this.pr.checks ?? [];
      let checksSection = null;
      if (checks.length) {
        const look = {
          fail:    { icon: "check-fail",    color: t.ansi1 },
          running: { icon: "check-running", color: t.ansi3 },
          pending: { icon: "check-pending", color: t.ansi3 },
          pass:    { icon: "check-pass",    color: t.ansi2 },
          skip:    { icon: "check-skip",    color: t.dim },
        };
        const counts = {};
        for (const c of checks) counts[c.outcome] = (counts[c.outcome] ?? 0) + 1;
        const summary = [
          counts.fail && `${counts.fail} failing`,
          (counts.running || counts.pending) && `${(counts.running ?? 0) + (counts.pending ?? 0)} in progress`,
          counts.pass && `${counts.pass} passed`,
          counts.skip && `${counts.skip} skipped`,
        ].filter(Boolean).join(" · ");

        const row = (c, i) => {
          const { icon, color } = look[c.outcome];
          const time = c.outcome === "pending" ? "queued" : c.outcome === "skip" ? "" : duration(c.startedAt, c.completedAt);
          const glyph = svg(`${ICON}/${icon}.svg`).size(14).flex_none().text_color(color);
          return h_flex().id(`pr-check-${i}`).h(26).px(6).mx(-6).gap(8).items_center().rounded(6)
            .tooltip(c.workflow ? `${c.workflow} / ${c.name}` : c.name)
            .when(!!c.url, el => el.cursor_pointer().hover(s => s.bg(t.hover))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(c.url); }))
            .child(c.outcome === "running" ? glyph.spin(1200) : glyph)
            .child(h_flex().flex_1().min_w(0).gap(4).text_size(12)
              .when(!!c.workflow, el => el
                .child(div().flex_none().w(96).truncate().text_color(t.dim).child(c.workflow))
                .child(div().flex_none().text_color(t.dim).child("/")))
              .child(div().min_w(0).truncate().text_color(c.outcome === "skip" ? t.dim : t.foreground).child(c.name)))
            .when(!!time, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(time)));
        };
        const shown = checks.filter(c => c.outcome !== "skip");
        const skipped = checks.filter(c => c.outcome === "skip");

        checksSection = v_flex().gap(2).mt(6)
          .child(h_flex().items_center().gap(6).pb(4)
            .child(div().text_size(12).font_semibold().text_color(t.foreground).flex_none().child("Checks"))
            .child(div().text_size(11).text_color(t.dim).truncate().child(summary)))
          .children(shown.map(row))
          .when(skipped.length > 0, el => el
            .child(h_flex().id("pr-checks-skipped").h(26).px(6).mx(-6).gap(8).items_center().rounded(6)
              .text_size(12).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => { cx.stop_propagation(); this.showSkipped = !this.showSkipped; cx.notify(); })
              .child(svg(`${ICON}/${this.showSkipped ? "chevron-down" : "chevron-right"}.svg`).size(14).flex_none())
              .child(`${skipped.length} skipped`))
            .when(this.showSkipped, el => el.children(skipped.map((c, i) => row(c, shown.length + i)))));
      }

      content = v_flex().id("pr-content").flex_1().min_h(0).overflow_y_scroll().p(14).gap(10)
        .child(h_flex().items_center()
          .child(div().text_size(12.5).text_color(t.ansi4).cursor_pointer()
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); })
            .child(`#${number}`))
          .child(div().flex_1())
          .child(div().size(22).rounded(6).flex().items_center().justify_center()
            .text_color(t.dim).cursor_pointer()
            .hover(s => s.bg(t.raised).text_color(t.foreground))
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); this.refresh(cx); })
            .child(svg(`${ICON}/refresh.svg`).size(13).flex_none())))
        .child(div().id("pr-title").w_full().text_size(14).font_semibold().text_color(t.foreground)
          .child(title))
        .child(h_flex().gap(6).items_center()
          .child(h_flex().px(6).py(2).rounded(10).bg(pill.bg).text_color(pill.fg).text_size(10.5).font_medium().flex_none().gap(4).items_center()
            .child(svg(`${ICON}/${pill.icon}.svg`).size(11).flex_none())
            .child(pillLabel(state)))
          .when(avatarReady, el => el.child(image(`${ICON}/avatars/${author}.png`).size(16).rounded_full().flex_none()))
          .when(!avatarReady, el => el.child(div().size(16).rounded_full().bg(t.raised).border_1().border_color(t.border).flex_none()))
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(author))
          .child(div().flex_1())
          .child(div().text_size(11.5).text_color(t.dim).flex_none().child(timeAgo(updatedAt))))
        .when(!!mergeButton, el => el.child(mergeButton))
        .when(!!checksSection, el => el.child(checksSection));
    }

    return v_flex().id("pr-panel").size_full().overflow_hidden().text_color(t.foreground)
      .child(content);
  }
}
