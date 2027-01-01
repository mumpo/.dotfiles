// One widget's job, kept fresh: reads its cache, watches state/dashboard/, and
// every 30 s runs the job when it's due (kit/schedule.js). Used by the widget's
// own copy and by the background copy (props {part: "background"}), which keeps
// `job.background` widgets polling before the Dashboard is ever shown. Both can
// run at once: run-job.sh's lock and the cache's freshness stop a double run.

import { exec, watchFolder, window } from "herdr";
import { publishBadge } from "./badges.js";
import { STATE, jobFor, jobTerminal, readRun, readState, runJob } from "./jobs.js";
import { isDue, parseDuration } from "./schedule.js";

const TICK = 30_000;

// scutil answers from the system's routing state, without sending anything.
async function reachable(host) {
  const r = await exec("scutil", ["-r", host]).catch(() => null);
  if (!r || r.code !== 0) return true;
  return !/Not Reachable/i.test(r.stdout) && /Reachable/i.test(r.stdout);
}

export class Runner {
  constructor(widget, props) {
    this.widget = widget;
    this.job = jobFor(widget, props);
    this.state = null;
    this.inFlight = null;
    this.busySince = null;
    this.offline = false;
    this.synced = undefined;
  }

  start(cx) {
    if (!this.job) return;
    const id = this.widget.id;
    cx.spawn(async (cx) => {
      await exec("mkdir", ["-p", STATE()]);
      await this.load();
      cx.notify();
      this.tick(cx, false);
      for (;;) {
        const changed = await watchFolder(STATE());
        if (changed.some(path => path === STATE() || path.includes(`/${id}.`))) {
          await this.load();
          cx.notify();
        }
      }
    });
    cx.timer.every(TICK, (cx) => this.tick(cx, false));
  }

  async load() {
    const id = this.widget.id;
    this.state = await readState(id);
    this.inFlight = await readRun(id, this.job);
    if (this.widget.badge) publishBadge(id, this.state?.data ? this.widget.badge(this.state.data) : null);
    // A widget that keeps a document from its job's data updates it once per fetch.
    if (this.widget.sync && this.state?.data != null && this.state.fetched_at !== this.synced) {
      this.synced = this.state.fetched_at;
      await this.widget.sync(this.state).catch((e) => console.log(`dashboard: ${id} sync failed: ${e?.message ?? e}`));
    }
  }

  // A reload can stop the task that would clear busySince, so it expires with the job's timeout.
  running() {
    if (!this.job) return false;
    const busy = this.busySince != null && Date.now() - this.busySince < parseDuration(this.job.timeout);
    return busy || Boolean(this.inFlight) || (this.job.kind === "claude" && Boolean(jobTerminal(this.widget.id)));
  }

  tick(cx, force) {
    if (!this.job || this.running()) return;
    if (!force) {
      if (this.job.whenHidden === "pause" && window() && !window().visible) return;
      if (!isDue(this.job, this.state, Date.now())) return;
    }
    this.busySince = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // Offline, a run would only fail and back off: skip it, and look again next tick.
        if (this.job.online && !(await reachable(this.job.online))) this.offline = true;
        else this.offline = (await runJob(this.widget.id, this.job)) === "offline";
      } catch (e) {
        this.state = { ...(this.state ?? {}), ok: false, error: String(e?.message ?? e), failed_at: Date.now() };
      }
      this.busySince = null;
      await this.load().catch(() => {});
      cx.notify();
    });
  }
}
