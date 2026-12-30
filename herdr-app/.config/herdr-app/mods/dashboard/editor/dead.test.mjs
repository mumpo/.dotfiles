import test from "node:test";
import assert from "node:assert/strict";
import { DeadKeys, compose, deadOf } from "./dead.js";

const key = (k, ch, mods = {}) => ({ key: k, keystroke: k, key_char: ch, modifiers: mods });
const run = (...events) => {
  const d = new DeadKeys();
  return events.map((e) => d.feed(e, e.key_char ?? null));
};

test("a dead key waits, and a space types the accent alone", () => {
  assert.deepEqual(run(key("`"), key("space", " ")), [false, "`"]);
  assert.deepEqual(run(key("´"), key("space", " ")), [false, "´"]);
});

test("on macOS the dead key is only a key-up", () => {
  const d = new DeadKeys();
  d.up(key("`"));
  assert.equal(d.feed(key("space", " "), " "), "`");
  d.up(key("space", " "));
  assert.equal(d.feed(key("space", " "), " "), " ", "a plain key-up leaves nothing pending");
  d.up(key("´"));
  assert.equal(d.feed(key("a", "a"), "a"), "á");
});

test("a letter takes the accent; anything else gets it in front", () => {
  assert.deepEqual(run(key("`"), key("a", "a")), [false, "à"]);
  assert.deepEqual(run(key("´"), key("e", "e")), [false, "é"]);
  assert.deepEqual(run(key("¨"), key("u", "u")), [false, "ü"]);
  assert.deepEqual(run(key("`"), key("x", "x")), [false, "`x"]);
});

test("a key that types nothing drops the accent; a second dead key types the first", () => {
  assert.deepEqual(run(key("`"), key("escape")), [false, null]);
  assert.deepEqual(run(key("`"), key("`"), key("space", " ")), [false, "`", "`"]);
});

test("only a bare printable key without a character is dead", () => {
  assert.equal(deadOf(key("`", "`")), null);
  assert.equal(deadOf(key("left")), null);
  assert.equal(deadOf(key("`", undefined, { control: true })), null);
  assert.equal(deadOf(key("`", undefined, { shift: true })), "^");
  assert.equal(compose("`", "à"), "à", "already composed by the platform");
});
