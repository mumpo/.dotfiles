import test from "node:test";
import assert from "node:assert/strict";
import { normalizeClaude, normalizeCodex, headline, tone, statusText, sortProviders, formatPlan, left, resetIn, ago, money, loadUsage, pending } from "./usage.js";

const now = Date.parse("2026-12-16T12:00:00Z");
const iso = hours => new Date(now + hours * 3600e3).toISOString();

test("claude: windows, past resets, extra usage, plan", () => {
  const p = normalizeClaude({ plan: "max", tier: "default_claude_max_20x", at: now / 1000, usage: {
    five_hour: { utilization: 52.4, resets_at: iso(2) },
    seven_day: { utilization: 40, resets_at: iso(-1) },
    seven_day_opus: null,
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1230 },
  } }, now);
  assert.equal(p.status, "ok");
  assert.equal(p.plan, "Max 20x");
  assert.deepEqual(p.windows.map(w => [w.label, w.used]), [["5h", 52.4], ["Weekly", 0]]);
  assert.equal(p.windows[1].resetsAt, null);
  assert.deepEqual(p.extra, { kind: "spend", used: 12.3, cap: 50 });
  assert.equal(p.at, now);
  assert.equal(headline(p).label, "5h");
});

test("claude: bare legacy cache, disabled extra usage, extra-only headline", () => {
  const legacy = normalizeClaude({ five_hour: { utilization: 10, resets_at: iso(1) }, extra_usage: { is_enabled: false } }, now);
  assert.equal(legacy.windows.length, 1);
  assert.equal(legacy.extra, null);
  assert.equal(legacy.plan, "");
  const extraOnly = normalizeClaude({ plan: "pro", usage: { extra_usage: { is_enabled: true, monthly_limit: 10000, used_credits: 8500 } } }, now);
  assert.deepEqual(headline(extraOnly), { label: "Extra", used: 85, resetsAt: null });
});

test("codex: windows by length, credits, plan", () => {
  const p = normalizeCodex({ at: 1, usage: { plan_type: "plus",
    rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 18000, reset_at: (now + 3600e3) / 1000 },
      secondary_window: { used_percent: 81, limit_window_seconds: 604800, reset_at: (now + 86400e3) / 1000 } },
    credits: { has_credits: true, unlimited: false, balance: "120.5" } } }, now);
  assert.equal(p.plan, "Plus");
  assert.deepEqual(p.windows.map(w => [w.label, w.used]), [["5h", 3], ["Weekly", 81]]);
  assert.deepEqual(p.extra, { kind: "credits", balance: 120.5, unlimited: false });
  assert.equal(headline(p).label, "Weekly");
  const bare = normalizeCodex({ usage: { plan_type: "free", rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800 }, secondary_window: null }, credits: { has_credits: false, balance: "0" } } }, now);
  assert.deepEqual(bare.windows.map(w => w.label), ["Weekly"]);
  assert.equal(bare.extra, null);
});

test("failures map to status text", () => {
  assert.equal(statusText(normalizeCodex({ error: "auth" })), "Sign in again: run codex");
  assert.equal(statusText(normalizeClaude({ error: "auth" })), "Sign in again: run claude");
  assert.equal(statusText(normalizeClaude({ error: "none" })), "Not signed in");
  assert.equal(statusText(normalizeClaude(null)), "Usage unavailable");
  assert.equal(statusText(pending()[0]), "Loading…");
  assert.equal(statusText(normalizeCodex({ usage: { plan_type: "plus" } })), "No usage data");
  assert.equal(headline(normalizeClaude({ error: "auth" })), null);
});

test("sorting, tone, formatting", () => {
  const a = normalizeClaude({ usage: { five_hour: { utilization: 20 } } }, now);
  const b = normalizeCodex({ usage: { plan_type: "plus", rate_limit: { primary_window: { used_percent: 60, limit_window_seconds: 18000 } } } }, now);
  const c = normalizeClaude({ error: "auth" });
  assert.deepEqual(sortProviders([c, a, b]).map(p => p.status === "ok" ? p.id : "failed"), ["codex", "claude", "failed"]);
  assert.deepEqual([tone(79), tone(80), tone(90)], ["ok", "warn", "urgent"]);
  assert.equal(formatPlan("pro"), "Pro");
  assert.equal(formatPlan("team_plus"), "Team plus");
  assert.equal(formatPlan(""), "");
  assert.equal(left(59 * 60), "59m");
  assert.equal(left(4 * 3600 + 59 * 60), "4h 59m");
  assert.equal(left(2 * 86400 + 10 * 3600), "2d 10h");
  assert.equal(resetIn(now - 1, now), null);
  assert.equal(ago(now - 30e3, now), "just now");
  assert.equal(ago(now - 180e3, now), "3m ago");
  assert.equal(money(12.3), "$12.30");
  assert.equal(money(150), "$150");
});

test("loadUsage runs both scripts and survives one failing", async () => {
  const calls = [];
  const exec = async (_sh, args) => {
    calls.push(args);
    if (args[0].endsWith("codex.sh")) throw new Error("boom");
    return { stdout: JSON.stringify({ plan: "pro", usage: { five_hour: { utilization: 1 } } }) };
  };
  const [claude, codex] = await loadUsage(exec, "/x", true);
  assert.deepEqual(calls.map(a => a.join(" ")), ["/x/usage-claude.sh --force", "/x/usage-codex.sh --force"]);
  assert.equal(claude.status, "ok");
  assert.equal(codex.status, "network");
});
