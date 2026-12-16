// Agent plan usage (Claude, Codex): fetched by usage-<id>.sh, normalized here. No gpui imports, so
// node:test can load it. A provider is { id, name, plan, status, windows: [{ label, used, resetsAt }],
// extra, at }: status "ok" | "auth" | "none" | "network"; resetsAt and at in ms; extra is
// { kind: "spend", used, cap } (dollars) or { kind: "credits", balance, unlimited } or null.

export const PROVIDERS = [
  { id: "claude", name: "Claude", signIn: "Sign in again: run claude" },
  { id: "codex", name: "Codex", signIn: "Sign in again: run codex" },
];
export const WARN = 80, URGENT = 90;

// Placeholders until the first fetch answers.
export function pending() {
  return PROVIDERS.map(({ id, name }) => ({ id, name, plan: "", status: "loading", windows: [], extra: null, at: null }));
}

const CLAUDE_LIMITS = [["five_hour", "5h"], ["seven_day", "Weekly"], ["seven_day_opus", "Weekly Opus"], ["seven_day_sonnet", "Weekly Sonnet"]];
const clamp = n => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
const capitalize = s => s ? s[0].toUpperCase() + s.slice(1) : "";

// A window whose reset has passed is a fresh one: 0% until the next fetch says otherwise.
function limit(label, used, resetsAt, now) {
  const gone = resetsAt !== null && resetsAt <= now;
  return { label, used: gone ? 0 : clamp(used), resetsAt: gone ? null : resetsAt };
}

function failed(id, json) {
  const meta = PROVIDERS.find(p => p.id === id);
  return json?.error ? { id, name: meta.name, plan: "", status: json.error, windows: [], extra: null, at: null } : null;
}

export function formatPlan(plan, tier = "") {
  if (!plan) return "";
  const multiple = /(\d+x)/.exec(tier || "")?.[1];
  return plan === "max" && multiple ? `Max ${multiple}` : capitalize(plan.replace(/_/g, " "));
}

export function normalizeClaude(json, now = Date.now()) {
  if (!json || typeof json !== "object") return failed("claude", { error: "network" });
  const fail = failed("claude", json);
  if (fail) return fail;
  // Before the {plan, usage} wrapper the cache held the bare endpoint reply.
  const u = json.usage ?? json;
  const windows = CLAUDE_LIMITS.filter(([k]) => u[k]).map(([k, label]) =>
    limit(label, u[k].utilization ?? 0, u[k].resets_at ? Date.parse(u[k].resets_at) : null, now));
  const e = u.extra_usage;
  const scale = 10 ** (e?.decimal_places ?? 2);
  const extra = e?.is_enabled && e.monthly_limit ? { kind: "spend", used: (e.used_credits ?? 0) / scale, cap: e.monthly_limit / scale } : null;
  return { id: "claude", name: "Claude", plan: formatPlan(json.plan, json.tier), status: "ok", windows, extra, at: json.at ? json.at * 1000 : null };
}

function codexLabel(seconds, fallback) {
  const minutes = Math.round((seconds ?? 0) / 60);
  if (!minutes) return fallback;
  if (minutes === 10080) return "Weekly";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

export function normalizeCodex(json, now = Date.now()) {
  if (!json || typeof json !== "object") return failed("codex", { error: "network" });
  const fail = failed("codex", json);
  if (fail) return fail;
  const u = json.usage ?? {};
  const windows = [["primary_window", "5h"], ["secondary_window", "Weekly"]]
    .map(([k, fallback]) => [u.rate_limit?.[k], fallback])
    .filter(([w]) => w && Number.isFinite(w.used_percent))
    .map(([w, fallback]) => limit(codexLabel(w.limit_window_seconds, fallback), w.used_percent, w.reset_at ? w.reset_at * 1000 : null, now));
  const c = u.credits;
  const balance = typeof c?.balance === "string" && c.balance.trim() ? Number(c.balance) : c?.balance;
  const extra = c && (c.has_credits || c.unlimited) && (c.unlimited || Number.isFinite(balance))
    ? { kind: "credits", balance: Math.max(0, Number.isFinite(balance) ? balance : 0), unlimited: Boolean(c.unlimited) } : null;
  return { id: "codex", name: "Codex", plan: formatPlan(u.plan_type), status: "ok", windows, extra, at: json.at ? json.at * 1000 : null };
}

// The tightest window, else extra spend against its cap; null when there's nothing to show.
export function headline(p) {
  if (p?.status !== "ok") return null;
  if (p.windows.length) return p.windows.reduce((a, b) => (b.used > a.used ? b : a));
  if (p.extra?.kind === "spend") return { label: "Extra", used: clamp((p.extra.used / p.extra.cap) * 100), resetsAt: null };
  return null;
}

export function tone(used) { return used >= URGENT ? "urgent" : used >= WARN ? "warn" : "ok"; }

// What a row shows instead of numbers.
export function statusText(p) {
  if (p.status === "loading") return "Loading…";
  if (p.status === "auth") return PROVIDERS.find(m => m.id === p.id)?.signIn ?? "Sign in again";
  if (p.status === "none") return "Not signed in";
  if (p.status === "network") return "Usage unavailable";
  return headline(p) ? "" : "No usage data";
}

// Tightest first; providers without numbers last, in PROVIDERS order.
export function sortProviders(list) {
  const rank = p => headline(p)?.used ?? -1;
  return [...list].sort((a, b) => rank(b) - rank(a));
}

// Seconds as "3h 54m", "6d 23h", "12m".
export function left(s) {
  s = Math.max(0, Math.round(s));
  return s < 3600 ? `${Math.max(1, Math.floor(s / 60))}m` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

export function resetIn(resetsAt, now = Date.now()) { return resetsAt && resetsAt > now ? left((resetsAt - now) / 1000) : null; }

export function ago(at, now = Date.now()) {
  if (!at) return "";
  const s = (now - at) / 1000;
  return s < 60 ? "just now" : `${left(s)} ago`;
}

export function money(n) { return `$${n.toFixed(n >= 100 ? 0 : 2)}`; }

// Runs both fetch scripts at once; one failing never hides the other.
export async function loadUsage(exec, dir, force = false) {
  const normalize = { claude: normalizeClaude, codex: normalizeCodex };
  return Promise.all(PROVIDERS.map(async ({ id }) => {
    const r = await exec("sh", [`${dir}/usage-${id}.sh`, ...(force ? ["--force"] : [])], { timeout: 20000 }).catch(() => null);
    let json = null;
    try { json = JSON.parse(r?.stdout || "null"); } catch {}
    return normalize[id](json);
  }));
}
