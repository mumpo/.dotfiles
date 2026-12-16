// The footer's usage strip ("Used ✳ 52% ⊛ 0%") and its popover: a compact roster of providers,
// tightest first, each drilling into its windows, reset times and extra usage or credits.
import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { exec, appHome } from "herdr";
import { pending, loadUsage, headline, tone, statusText, sortProviders, resetIn, ago, money } from "./usage.js";

const POLL = 60000;
// Claude keeps its brand colour; the OpenAI knot is monochrome, drawn in the theme's foreground
// so it's white on dark themes and black on light ones.
const icon = (t, id, size) => id === "claude"
  ? image("mods/chat/claude-star.svg").size(size).flex_none()
  : svg("mods/branch-picker/openai.svg").size(size).flex_none().text_color(t.foreground);
const dir = () => `${appHome().replace(/\\/g, "/")}/mods/branch-picker`;
// Numbers stay plain until they need attention; bars in the drill-down are always health-coloured.
const tint = (t, used) => ({ urgent: t.ansi1, warn: t.ansi3 })[tone(used)] ?? null;
const health = (t, used) => tint(t, used) ?? t.ansi2;
const pct = used => `${Math.round(used)}%`;

function bar(t, used, color, { w, h }) {
  return div().flex_none().when(w != null, el => el.w(w)).when(w == null, el => el.w_full()).h(h).rounded(h / 2).bg(t.border)
    .child(div().h(h).rounded(h / 2).bg(color).w(`${Math.max(used > 0 ? 3 : 0, Math.min(100, used))}%`));
}

export class UsageMenu {
  constructor() {
    this.providers = pending();
    this.loading = false;
    this.open = false;
    this.detail = null;
    this.seq = 0;
  }

  start(cx) {
    cx.spawn(async cx => {
      for (;;) {
        await this.load(cx, false);
        await cx.sleep(POLL);
      }
    });
  }

  // The newest request wins, so a refresh during a poll isn't undone by the older answer.
  async load(cx, force) {
    const seq = ++this.seq;
    this.loading = true;
    cx.notify();
    const list = await loadUsage(exec, dir(), force);
    if (seq !== this.seq) return;
    this.providers = list;
    this.loading = false;
    cx.notify();
  }

  refresh(cx) { cx.spawn(cx => this.load(cx, true)); }

  refreshButton(t, id) {
    return div().id(id).p(3).rounded(4).flex_none().cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); this.refresh(cx); })
      .child(svg("mods/branch-picker/refresh.svg").size(12).when(this.loading, el => el.spin(900)));
  }

  strip(t) {
    const chips = this.providers.map(p => {
      const top = headline(p);
      return h_flex().gap(4).items_center()
        .child(icon(t, p.id, 12))
        .child(div().text_color(top ? tint(t, top.used) ?? t.muted : t.dim).child(top ? pct(top.used) : "–"));
    });
    return Popover.new("usage-popover").open(this.open).anchor("bottom_left")
      .on_open_change((open, cx) => { this.open = open; if (open) this.detail = null; cx.notify(); })
      .trigger(h_flex().id("usage-trigger").px(5).py(3).gap(9).items_center().rounded(4).cursor_pointer()
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .child(div().text_color(t.dim).child("Used")).children(chips))
      .content(this.panel(t));
  }

  panel(t) {
    const p = this.detail && this.providers.find(x => x.id === this.detail);
    return v_flex().id("usage-panel").w(380).p(6).bg(t.popover).rounded(10).border_1().border_color(t.border).shadow_lg()
      .text_size(13).text_color(t.foreground)
      .child(p ? this.detailView(t, p) : this.roster(t));
  }

  header(t, ...children) {
    return h_flex().h(34).px(8).gap(6).items_center().children(children);
  }

  roster(t) {
    return v_flex()
      .child(this.header(t,
        div().font_semibold().child("Usage"),
        div().text_color(t.dim).child("· all agents"),
        div().flex_1(),
        this.refreshButton(t, "usage-refresh")))
      .child(div().h(1).mx(2).my(4).bg(t.border))
      .children(sortProviders(this.providers).map(p => this.row(t, p)));
  }

  name(t, p) {
    return h_flex().min_w(0).gap(0).items_center().truncate()
      .child(div().font_medium().child(p.name))
      .when(Boolean(p.plan), el => el.child(div().text_color(t.muted).child(` · ${p.plan}`)));
  }

  iconBox(t, p) {
    return div().size(22).flex_none().rounded(6).border_1().border_color(t.border).bg(t.raised).flex().items_center().justify_center()
      .child(icon(t, p.id, 13));
  }

  row(t, p) {
    const top = headline(p);
    const reset = top && resetIn(top.resetsAt);
    return h_flex().id(`usage-row-${p.id}`).h(38).px(8).gap(10).items_center().rounded(7).cursor_pointer()
      .hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { this.detail = p.id; cx.notify(); })
      .child(this.iconBox(t, p))
      .child(this.name(t, p))
      .child(div().flex_1())
      .when(!top, el => el.child(div().text_size(11.5).text_color(t.muted).child(statusText(p))))
      .when(Boolean(top), el => el
        .when(Boolean(reset), el => el.child(div().text_size(11.5).text_color(t.dim).child(reset || "")))
        .child(bar(t, top?.used ?? 0, t.muted, { w: 30, h: 5 }))
        .child(div().w(38).flex_none().text_right().font_medium().text_color(top ? tint(t, top.used) ?? t.foreground : t.foreground).child(top ? pct(top.used) : "")))
      .child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim));
  }

  detailView(t, p) {
    const message = statusText(p);
    const sections = p.windows.map(w => this.section(t, w.label, `${pct(w.used)} used`, w.used, resetIn(w.resetsAt) ? `Resets in ${resetIn(w.resetsAt)}` : ""));
    if (p.extra?.kind === "spend") {
      const used = (p.extra.used / p.extra.cap) * 100;
      sections.push(this.section(t, "Extra usage", `${money(p.extra.used)} / ${money(p.extra.cap)}`, used, "Monthly spend cap"));
    } else if (p.extra?.kind === "credits") {
      sections.push(h_flex().px(8).py(6).justify_between()
        .child(div().child("Credits"))
        .child(div().font_medium().child(p.extra.unlimited ? "Unlimited" : p.extra.balance.toLocaleString("en-US", { maximumFractionDigits: 2 }))));
    }
    return v_flex()
      .child(this.header(t,
        div().id("usage-back").p(3).rounded(4).flex_none().cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.detail = null; cx.notify(); })
          .child(svg("mods/workspace-chrome/chevron-left.svg").size(12)),
        this.iconBox(t, p),
        this.name(t, p),
        div().flex_1(),
        this.refreshButton(t, "usage-detail-refresh")))
      .child(div().h(1).mx(2).my(4).bg(t.border))
      .when(p.status !== "ok" || !sections.length, el => el.child(div().px(8).py(6).text_color(t.muted).child(message || "No usage data")))
      .children(sections)
      .when(Boolean(p.at), el => el.child(div().px(8).pt(4).pb(2).text_size(11).text_color(t.dim).child(`Updated ${ago(p.at)}`)));
  }

  section(t, label, value, used, caption) {
    return v_flex().px(8).py(6).gap(5)
      .child(h_flex().justify_between().items_center()
        .child(div().child(label))
        .child(div().font_medium().text_color(tint(t, used) ?? t.foreground).child(value)))
      .child(bar(t, used, health(t, used), { h: 5 }))
      .when(Boolean(caption), el => el.child(div().text_size(11).text_color(t.dim).child(caption)));
  }
}
