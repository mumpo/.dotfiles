// The mods using space groups carry copies of groups.js (mods can't import each
// other): this fails when one has drifted. Fix by editing this folder's
// groups.js and running sync-groups.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const canonical = readFileSync(join(here, "groups.js"), "utf8");

for (const mod of ["space-group", "space-ungroup", "quick-jump"]) {
  test(`mods/${mod}/groups.js matches spaces-cards/groups.js`, () => {
    assert.equal(readFileSync(join(here, "..", mod, "groups.js"), "utf8"), canonical, "run mods/spaces-cards/sync-groups.sh");
  });
}
