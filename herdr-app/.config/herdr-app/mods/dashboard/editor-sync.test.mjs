// editor/ is a copy of mods/markdown/editor/ (mods can't import each other):
// this fails when it has drifted. Fix by editing the canonical copy and
// running mods/markdown/sync-editor.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const canonical = join(here, "..", "markdown", "editor");
const copy = join(here, "editor");
const sources = (dir) => readdirSync(dir).filter((f) => /\.(m?js)$/.test(f)).sort();

test("editor/ matches mods/markdown/editor/", () => {
  assert.deepEqual(sources(copy), sources(canonical), "the same files");
  for (const f of sources(canonical)) {
    assert.equal(readFileSync(join(copy, f), "utf8"), readFileSync(join(canonical, f), "utf8"), `${f} differs: run mods/markdown/sync-editor.sh`);
  }
});
