// Runs widget jobs through jobs/run-job.sh, which owns the lock and writes the
// cache file; the views only read it. `command` jobs run with exec (short,
// deterministic); `claude` jobs run as an off-screen herdr-core terminal, so
// they outlive exec's 10-minute cap and can be peeked at while they run.

import { appHome, exec, hc, readTextFile, terminals } from "herdr";
import { parseDuration } from "./schedule.js";

export const STATE = () => `${appHome()}/state/dashboard`;
const SCRIPT = () => `${appHome()}/mods/dashboard/jobs/run-job.sh`;
const BUSY = 75;
const OFFLINE = 69;

const DEFAULTS = {
  command: { timeout: "60s", whenHidden: "pause" },
  claude: { timeout: "15m", whenHidden: "run" },
};
const OVERRIDABLE = ["every", "at", "days", "hours", "timeout", "whenHidden", "model"];

// The widget's job with the layout block's props on top: the layout says how often.
export function jobFor(widget, props) {
  const base = widget.job;
  if (!base) return null;
  const job = { ...DEFAULTS[base.kind], ...base };
  for (const key of OVERRIDABLE) if (props?.[key] !== undefined) job[key] = props[key];
  return job;
}

const fromModDir = (path) => (path.startsWith("/") ? path : `${appHome()}/mods/dashboard/${path}`);

async function readJson(path) {
  const text = await readTextFile(path).catch(() => null);
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

export const readState = (id) => readJson(`${STATE()}/${id}.json`);

// The run in flight, if its lock is younger than the job's timeout.
export async function readRun(id, job) {
  const info = await readJson(`${STATE()}/${id}.lock/info.json`);
  if (!info?.started_at) return null;
  return Date.now() - info.started_at < parseDuration(job.timeout) ? info : null;
}

export function jobTerminal(id) {
  return terminals().find(t => t.labels?.["herdr.dashboard"] === id)?.address ?? null;
}

// Resolves once the run is started (claude) or finished (command); the cache
// file change is what the views wait on either way.
export async function runJob(id, job) {
  const seconds = Math.ceil(parseDuration(job.timeout) / 1000);
  const wrapper = [STATE(), id, "--timeout", String(seconds)];
  if (job.kind === "command") {
    const r = await exec(SCRIPT(), [...wrapper, "--", ...job.argv.map((a, i) => (i === 0 ? fromModDir(a) : a))],
      { timeout: Math.min(600_000, seconds * 1000 + 5000) });
    return r.code === BUSY ? "busy" : r.code === OFFLINE ? "offline" : r.code === 0 ? "ok" : "failed";
  }
  if (job.kind === "claude") {
    if (jobTerminal(id)) return "busy";
    const schema = await readTextFile(fromModDir(job.schema));
    if (!schema) throw new Error(`missing schema ${job.schema}`);
    const claude = ["claude", "-p", "--output-format", "json", "--json-schema", schema, "--no-session-persistence",
      ...(job.model ? ["--model", job.model] : []), ...(job.args ?? [])];
    const r = await hc(["run", "--json", "--bg", "--rm", "--no-parent", "--name", `dash-${id}`,
      "--label", `herdr.dashboard=${id}`, "--cwd", STATE(), "--",
      SCRIPT(), ...wrapper, "--claude", "--stdin", fromModDir(job.prompt), "--", ...claude]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `hc run exited ${r.code}`);
    return "started";
  }
  throw new Error(`unknown job kind ${job.kind}`);
}
