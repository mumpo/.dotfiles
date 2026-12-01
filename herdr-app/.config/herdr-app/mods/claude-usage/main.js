// Claude usage at the bottom of the sidebar (block "usage" in the layout): one
// row: name, bar and numbers of the plan limits' fullest %, or, when the account has no
// 5h/7d limits, the extra-usage spend against its monthly cap. Data: usage.sh (OAuth usage endpoint, cached 5 min).
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, exec, appHome, run } from "herdr";

const BLOCK = "usage", ROW = 28;
const LIMITS = [["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_opus", "7d Opus"], ["seven_day_sonnet", "7d Sonnet"]];

// Seconds as "3h 54m", "6d 23h", "12m".
function left(s) {
  s = Math.max(0, Math.round(s));
  return s < 3600 ? `${Math.max(1, Math.floor(s / 60))}m` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export default class ClaudeUsage extends View {
  init(_props, cx) {
    this.limits = [];
    this.extra = null;
    this.height = 0;
    cx.spawn(async (cx) => {
      for (;;) {
        await this.load();
        cx.notify();
        await cx.sleep(60000);
      }
    });
  }

  async load() {
    const r = await exec("sh", [`${appHome().replace(/\\/g, "/")}/mods/claude-usage/usage.sh`]).catch(() => null);
    let u = null;
    try { u = JSON.parse(r?.stdout || "null"); } catch {}
    const now = Date.now() / 1000;
    this.limits = LIMITS.filter(([k]) => u?.[k]).map(([k, label]) => {
      const resets = u[k].resets_at ? Date.parse(u[k].resets_at) / 1000 : null;
      const gone = resets && resets <= now;
      return { label, used: gone ? 0 : Math.max(0, Math.min(100, u[k].utilization ?? 0)), left: resets && !gone ? resets - now : null };
    });
    const e = u?.extra_usage;
    const div100 = 10 ** (e?.decimal_places ?? 2);
    this.extra = e?.is_enabled && e.monthly_limit ? { used: (e.used_credits ?? 0) / div100, cap: e.monthly_limit / div100, pct: Math.min(100, (e.used_credits / e.monthly_limit) * 100) } : null;
    this.fit();
  }

  rows() {
    const rows = [...this.limits];
    if (this.extra) rows.push({ label: "Extra", used: this.extra.pct, text: `$${this.extra.used.toFixed(2)} / $${this.extra.cap.toFixed(0)}`, left: null });
    return rows;
  }

  fit() {
    const n = this.rows().length;
    const h = n ? 6 + ROW : 0;
    if (h !== this.height) { this.height = h; run("layout.resize", { id: BLOCK, px: h }); }
  }

  color(t, used) { return used >= 80 ? t.ansi1 : used >= 50 ? t.ansi3 : t.ansi2; }

  render() {
    const t = theme();
    const rows = this.rows();
    if (!rows.length) return div();
    const top = rows.reduce((a, b) => (b.used > a.used ? b : a));
    const c = this.color(t, top.used);
    return h_flex().w_full().h(6 + ROW).px(14).gap(8).items_center().border_t(1).border_color(t.border).bg(t.chrome).text_size(12)
      .child(div().flex_none().text_color(t.muted).child("Claude"))
      .child(div().flex_1().min_w(0).h(4).rounded(2).bg(t.border)
        .child(div().h(4).rounded(2).bg(c).w(`${Math.max(top.used > 0 ? 3 : 0, top.used)}%`)))
      .child(div().flex_none().text_color(c).child(top.text ?? `${Math.round(top.used)}%`));
  }
}
