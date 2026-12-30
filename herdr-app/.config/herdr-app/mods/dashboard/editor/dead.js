// Dead keys (` ´ ^ ¨ ~ on a Spanish or French layout). The platform composes them
// only for text inputs, and the editor reads raw key events (where a dead key is
// a key-up with no character), so the accent waits here for the next key, as
// macOS does it: a space types the accent alone, a letter takes it (à),
// anything else types it in front of itself.

const MARK = { "`": "̀", "´": "́", "^": "̂", "ˆ": "̂", "~": "̃", "˜": "̃", "¨": "̈" };
const SPACING = { "ˆ": "^", "˜": "~" };
const SHIFTED = { "`": "^", "´": "¨" };

// The accent a key event leaves pending: a printable key that types nothing.
export function deadOf(e) {
  const m = e.modifiers ?? {};
  if (e.key_char || m.control || m.platform || m.alt || m.function || [...(e.key ?? "")].length !== 1) return null;
  const k = m.shift ? SHIFTED[e.key] ?? e.key : e.key;
  return k in MARK ? k : null;
}

// What `accent` and then `ch` type.
export function compose(accent, ch) {
  const alone = SPACING[accent] ?? accent;
  if (ch === " ") return alone;
  const joined = (ch + MARK[accent]).normalize("NFC");
  if ([...joined].length === 1) return joined;
  // Already composed by the platform, or the accent pressed again.
  if (ch === alone || ch === accent || !/^[\x20-\x7e]$/.test(ch)) return ch;
  return alone + ch;
}

export class DeadKeys {
  constructor() { this.pending = null; }

  // On macOS a dead key sends no key-down, only its key-up.
  up(e) {
    const accent = deadOf(e);
    if (accent) this.pending = accent;
  }

  // `e` with `ch`, the character it types (or null): false when the key only
  // left an accent pending, else the character to type (null for a key that types none).
  feed(e, ch) {
    const accent = deadOf(e);
    if (accent) {
      const before = this.pending;
      this.pending = accent;
      return before ? SPACING[before] ?? before : false;
    }
    const before = this.pending;
    this.pending = null;
    if (!before || ch == null) return ch;
    return compose(before, ch);
  }
}
