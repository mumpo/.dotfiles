// A widget's count on the Dashboard icon in the activity bar, which sums
// shared "activity.badges".dashboard.

import { setShared, shared } from "herdr";

export function publishBadge(id, value) {
  const all = shared("activity.badges") ?? {};
  const mine = all.dashboard ?? {};
  if ((mine[id] ?? null) === (value ?? null)) return;
  setShared("activity.badges", { ...all, dashboard: { ...mine, [id]: value ?? null } });
}
