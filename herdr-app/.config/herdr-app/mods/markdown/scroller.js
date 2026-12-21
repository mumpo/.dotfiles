// A scrolling list drawn by the mod itself: only the rows on screen are
// built, like a virtual list, but they're ordinary elements, so rows can
// have their own buttons, hover and drag handlers (inside the app's virtual
// lists they can't). The wheel and the thumb move it; code keeps a row in
// view. Shared (linked; install copies it).
// Copied from gitview-diff; `shift: false` leaves the sideways offset
// (`left`) to the rows, so a split diff can scroll each half's code.
// Copied from review; `sub` reveals a part of a tall item (a line of a long block).

import { div } from "gpui-kit";
import { v_flex } from "gpui-base";

const BAR = 6;

export class Scroller {
  constructor(id) {
    this.id = id;
    this.top = 0;
    this.left = 0;
    this.width = 0;
    this.viewportHeight = 0;
    this.contentWidth = 0;
    this.height = 0;
    this.sizes = null;
    this.offsets = [0];
    this.dragging = null;
  }

  // Item heights.
  measure(list) {
    const offsets = new Array(list.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < list.length; i++) offsets[i + 1] = offsets[i] + list[i];
    this.sizes = list;
    this.offsets = offsets;
    this.clamp();
  }

  total() {
    return this.offsets[this.offsets.length - 1];
  }

  clamp() {
    this.top = Math.max(0, Math.min(this.top, this.total() - (this.height || this.viewportHeight)));
    this.left = Math.max(0, Math.min(this.left, this.contentWidth - this.width));
  }

  // The item under a y in the viewport (or -1).
  indexAt(y) {
    const at = this.top + y;
    let lo = 0;
    let hi = this.sizes.length - 1;
    if (hi < 0 || at < 0 || at >= this.total()) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.offsets[mid] <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  // Scroll just enough to show item `i` (with `margin` px around it), or
  // put it in the middle: on the next draw, once the rows are measured.
  // `marginTop` (default `margin`) keeps room for what's pinned on top.
  reveal(i, { center = false, margin = 0, marginTop = margin, sub = null } = {}) {
    this.pending = { i, center, margin, marginTop, sub };
  }

  apply({ i, center, margin, marginTop = margin, sub = null }) {
    if (i < 0 || i >= this.sizes.length) return;
    let a = this.offsets[i];
    let b = this.offsets[i + 1];
    if (sub) { const h = b - a; b = a + Math.min(h, sub[1]); a += Math.min(h, sub[0]); }
    if (center) this.top = a - (this.height - (b - a)) / 2;
    else if (a - marginTop < this.top) this.top = a - marginTop;
    else if (b + margin > this.top + this.height) this.top = b + margin - this.height;
    this.clamp();
  }

  // Slides `top` to `target` (ease-out, ~140 ms): a burst of frames that
  // ends on arrival, or when the wheel, the thumb or another move takes over.
  glide(target, cx) {
    this.stopGlide();
    target = Math.max(0, Math.min(target, this.total() - (this.height || this.viewportHeight)));
    const from = this.top, t0 = Date.now();
    if (Math.abs(target - from) < 1) { this.top = target; cx.notify(); return; }
    this.gliding = target;
    this.glideTask = cx.timer.every(16, (cx) => {
      if (this.gliding !== target) return;
      const p = Math.min(1, (Date.now() - t0) / 140);
      this.top = from + (target - from) * (1 - (1 - p) ** 3);
      if (p >= 1) this.stopGlide();
      cx.notify();
    });
  }

  stopGlide() {
    this.glideTask?.cancel();
    this.glideTask = null;
    this.gliding = null;
  }

  // The element: `render(i)` builds item i. Wheel, size and the thumb are
  // handled here; `cx.notify()` redraws.
  view(t, render, { contentWidth = 0, shift = true } = {}) {
    this.contentWidth = contentWidth;
    const horizontal = contentWidth > this.width + 1 && this.width > 0;
    this.height = Math.max(0, this.viewportHeight - (horizontal ? BAR + 2 : 0));
    this.clamp();
    if (this.pending && this.height) {
      const p = this.pending;
      this.pending = null;
      this.apply(p);
    }
    const n = this.sizes?.length ?? 0;
    let start = Math.max(0, this.indexAt(0));
    let end = start;
    while (end < n && this.offsets[end] < this.top + this.height + 1) end++;
    if (!this.height) end = Math.min(n, 60);
    const items = [];
    for (let i = start; i < end; i++) items.push(render(i));
    const total = this.total();
    const over = total > this.height + 1 && this.height > 0;
    const thumb = over ? Math.max(24, (this.height * this.height) / total) : 0;
    const thumbTop = over ? ((this.height - thumb) * this.top) / (total - this.height) : 0;
    const horizontalTrack = Math.max(0, this.width - (over ? BAR + 2 : 0));
    const horizontalThumb = horizontal ? Math.min(horizontalTrack, Math.max(24, horizontalTrack * this.width / contentWidth)) : 0;
    const horizontalLeft = horizontal ? (horizontalTrack - horizontalThumb) * this.left / (contentWidth - this.width) : 0;
    return div()
      .id(this.id)
      .relative()
      .flex_1()
      .min_h(0)
      .w_full()
      .overflow_hidden()
      .on_size_change((size, cx) => {
        if (size.height === this.viewportHeight && size.width === this.width) return;
        this.width = size.width;
        this.viewportHeight = size.height;
        this.height = Math.max(0, size.height - (contentWidth > size.width + 1 ? BAR + 2 : 0));
        this.clamp();
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        this.stopGlide();
        const before = [this.top, this.left];
        if (e.modifiers?.shift && !e.delta.x) this.left -= e.delta.y;
        else {
          this.top -= e.delta.y;
          this.left -= e.delta.x;
        }
        this.clamp();
        if (this.top !== before[0] || this.left !== before[1]) cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (!this.dragging) return;
        const d = this.dragging;
        if (d.axis === "x") {
          this.left = d.left + ((e.position.x - d.x) * (contentWidth - this.width)) / Math.max(1, horizontalTrack - horizontalThumb);
        } else {
          this.top = d.top + ((e.position.y - d.y) * (total - this.height)) / Math.max(1, this.height - thumb);
        }
        this.clamp();
        cx.notify();
      })
      .on_mouse_up("left", () => { this.dragging = null; })
      .child(div().absolute().inset_0().bottom(horizontal ? BAR + 2 : 0).overflow_hidden()
        .child(v_flex().absolute().left(shift ? -this.left : 0).w(shift ? Math.max(this.width, contentWidth) : this.width).top(this.offsets[start] - this.top).children(items)))
      .when(over, (e) =>
        e.child(
          div()
            .id(`${this.id}-thumb`)
            .absolute()
            .right(1)
            .w(BAR)
            .top(thumbTop)
            .h(thumb)
            .rounded(3)
            .bg(t.border)
            .hover((s) => s.bg(t.input ?? t.muted))
            .on_mouse_down("left", (ev, cx) => {
              this.stopGlide();
              this.dragging = { axis: "y", y: ev.position.y, top: this.top };
              cx.stop_propagation();
            }),
        ),
      )
      .when(horizontal, (e) => e.child(div().absolute().bottom(0).left(0).right(0).h(BAR + 2).bg(t.background)
        .child(div().id(`${this.id}-thumb-x`).absolute().left(horizontalLeft).bottom(1).w(horizontalThumb).h(BAR).rounded(3)
          .bg(t.border).hover((s) => s.bg(t.input ?? t.muted))
          .on_mouse_down("left", (ev, cx) => {
            this.dragging = { axis: "x", x: ev.position.x, left: this.left };
            cx.stop_propagation();
          }))));
  }
}
