// Documents the dashboard owns (attention cards, dismissed items), kept next to
// the job caches. Updates are compare-and-swap: a write that lost a race with
// another copy re-reads and applies the change again.

import { readTextFile, writeTextFile } from "herdr";
import { STATE } from "./jobs.js";

const path = (name) => `${STATE()}/${name}.json`;

export async function readDoc(name, fallback) {
  const text = await readTextFile(path(name));
  if (!text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

export async function updateDoc(name, fallback, change) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const text = await readTextFile(path(name));
    let value = JSON.parse(JSON.stringify(fallback));
    if (text) { try { value = JSON.parse(text); } catch { /* a broken file starts over from fallback */ } }
    const next = change(value);
    // No change, no write: a write wakes every watcher of state/dashboard/.
    if (next === value && text) return next;
    try {
      await writeTextFile(path(name), JSON.stringify(next, null, 2) + "\n", text);
      return next;
    } catch (e) {
      if (attempt === 4) throw e;
    }
  }
}
