// Needs your attention: one list of cards to act on (specs/attention.md). Cards
// come in kinds: todos I add, and PRs waiting on my review, which the widget's
// job (jobs/prs-review.mjs) finds and ranks. A `view` widget with a job: it owns
// its document (state/dashboard/cards.json) through kit/store.js, and `sync`
// folds each fetch of PRs into it (kit/cards.js reconcilePrs).
// Today holds what's due today or earlier, then what was done today; Upcoming
// holds what's scheduled later (a snoozed PR). Drag a row by its grip, or
// alt+↑/↓, to reorder, across kinds. Clicking a row opens it as a page in place
// of the list, laid out like a Notion database item: a todo's title, properties
// and notes in the Markdown editor the Markdown tab uses (editor/, synced from
// mods/markdown/editor); a PR's facts and description, with Review.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, CalendarState, Input, InputState, Popup, TextView } from "gpui-base";
import { checking, notify, settings, theme, watchFolder } from "herdr";
import { MarkdownEditor } from "../editor/editor.js";
import { onFocus } from "../kit/focus.js";
import { STATE } from "../kit/jobs.js";
import { readDoc, updateDoc } from "../kit/store.js";
import { publishBadge } from "../kit/badges.js";
import { openUrl } from "../kit/actions.js";
import { reviewPr } from "../kit/review.js";
import { ago } from "../kit/card.js";
import * as cards from "../kit/cards.js";
import * as ring from "../kit/ring.js";

const ID = "attention";
const DOC = "cards";
const EMPTY = { items: [], dismissed: {} };
const ROW_H = 30;
const PR_ROW_H = 46;
const rowHeight = (item) => (cards.isPr(item) ? PR_ROW_H : ROW_H);
const ICON = "mods/dashboard/icons";
// The runtime's toLocaleDateString ignores its options.
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const stop = (_e, cx) => cx.stop_propagation();
// Controls keep a clear border, so the ring's accent doesn't move them.
const CLEAR = "#00000000";
const ringed = (el, on, t) => el.border(1).border_color(on ? t.accent : CLEAR);
const pad = (n) => String(n).padStart(2, "0");

function dayLabel(day, today) {
  if (day === today) return "Today";
  if (day === cards.addDays(today, 1)) return "Tomorrow";
  const [, m, d] = day.split("-").map(Number);
  return `${DAYS[cards.weekday(day)]} ${d} ${MONTHS[m - 1]}`;
}

function momentLabel(ms, today) {
  const d = new Date(ms);
  const day = cards.localDay(ms);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${dayLabel(day, today)} ${time}`;
}

export class AttentionView extends View {
  init(props, cx) {
    // Moved onto with ctrl+h/j/k/l: the list or page takes the keys (the notes keep typing).
    onFocus(props?.slot, () => {
      if (this.typing !== "notes") this.typing = null;
      this.focus.focus();
    });
    this.doc = EMPTY;
    this.today = cards.localDay();
    // The focus ring (kit/ring.js): on the list, on the open page, in the calendar.
    this.at = { area: "add" };
    this.pageAt = { area: "title", index: 0 };
    this.cal = { zone: "grid", quick: 0, day: this.today };
    this.hovered = null;
    this.scheduling = null;
    this.drag = null;
    this.open = null;
    this.typing = null;
    this.menuOpen = false;
    // PR cards whose Review is under way: {id: "Cloning…"}.
    this.reviewing = {};
    this.focus = cx.focus_handle();
    // One editor, given each opened task's notes. It types where it's clicked;
    // Esc goes to Normal, and Esc again gives the keys back to the page.
    this.editor = new MarkdownEditor({
      id: "todo-notes",
      handle: this.focus,
      column: 760,
      pad: 0,
      top: 0,
      clickInsert: true,
      onFlush: (cx) => this.flush(cx),
      onSave: (cx) => this.flush(cx),
      onLink: (url, cx) => cx.open_url(url),
      onEscape: (cx) => this.leaveNotes(cx),
      onActivate: () => { this.typing = "notes"; this.editor.active = true; this.pageAt = { area: "notes", index: 0 }; },
    });
    this.editor.active = false;
    this.calendar = CalendarState.new();
    this.input = InputState.new({ placeholder: "Add a todo…" });
    this.input.on("submit", (_e, cx) => {
      const title = this.input.value();
      if (!title.trim()) return;
      this.input.set_value("");
      this.change(cx, doc => cards.add(doc, title, this.today));
    });
    this.titleField = InputState.new({ placeholder: "Untitled" });
    this.titleField.on("submit", (_e, cx) => { this.flush(cx); this.enterNotes(cx); });
    this.trackTyping(this.input, "add");
    this.trackTyping(this.titleField, "title");
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.setDoc(await readDoc(DOC, EMPTY));
      cx.notify();
      for (;;) {
        const changed = await watchFolder(STATE());
        if (changed.some(path => path === STATE() || path.endsWith(`/${DOC}.json`))) {
          this.setDoc(await readDoc(DOC, EMPTY));
          if (this.open && !this.item(this.open)) { this.open = null; this.restNotes(); }
          cx.notify();
        }
      }
    });
    // Notes are saved a moment after typing stops, and on blur.
    cx.timer.every(1000, (cx) => this.flush(cx));
    // Past days roll into Today at midnight.
    cx.timer.every(60_000, (cx) => {
      const today = cards.localDay();
      if (today !== this.today) { this.today = today; cx.notify(); }
    });
  }

  setDoc(doc) {
    this.doc = doc;
    publishBadge(ID, cards.unseen(doc) || null);
  }

  item(id) {
    return this.doc.items.find(i => i.id === id) ?? null;
  }

  // The row under the list's ring.
  get selected() {
    return this.at?.id ?? null;
  }

  set selected(id) {
    this.at = id == null ? { area: "add" } : ring.listNormal(this.areas(), { area: "today", id, control: "title" });
  }

  areas() {
    return ring.listAreas(cards.groups(this.doc, this.today));
  }

  trackTyping(state, name) {
    state.on("focus", (_e, cx) => {
      this.typing = name;
      if (name === "add") this.at = { area: "add" };
      if (name === "title") this.pageAt = { area: "title", index: 0 };
      cx.notify();
    });
    state.on("blur", (_e, cx) => {
      if (this.typing === name) this.typing = null;
      this.flush(cx);
      cx.notify();
    });
  }

  // The notes take the keys, typing at their end.
  enterNotes(cx) {
    this.typing = "notes";
    this.pageAt = { area: "notes", index: 0 };
    this.editor.active = true;
    this.editor.insert();
    this.focus.focus();
    cx.notify();
  }

  // The notes give the keys back to the page.
  leaveNotes(cx) {
    this.restNotes();
    this.flush(cx);
    this.focus.focus();
    cx.notify();
  }

  restNotes() {
    this.editor.rest();
    this.editor.active = false;
    this.editor.keysOpen = false;
    if (this.typing === "notes") this.typing = null;
  }

  // Applies the change at once, then writes it (compare-and-swap with other copies).
  change(cx, fn) {
    this.setDoc(fn(this.doc));
    cx.notify();
    cx.spawn(async (cx) => {
      this.setDoc(await updateDoc(DOC, EMPTY, doc => cards.prune(fn(doc))));
      cx.notify();
    });
  }

  // Writes what the detail fields hold, if it differs from the document.
  flush(cx) {
    const item = this.open && this.item(this.open);
    if (!item || !cards.isTodo(item)) return;
    const id = item.id;
    const title = this.titleField.value().trim();
    const notes = this.editor.text;
    const titleChanged = title && title !== item.title;
    const notesChanged = notes.trim() ? notes !== item.notes : item.notes != null;
    if (!titleChanged && !notesChanged) return;
    this.change(cx, doc => {
      let next = doc;
      if (titleChanged) next = cards.rename(next, id, title);
      if (notesChanged) next = cards.setNotes(next, id, notes);
      return next;
    });
  }

  openDetail(cx, id) {
    const item = this.item(id);
    if (!item) return;
    if (this.open === id) return;
    this.flush(cx);
    this.open = id;
    this.selected = id;
    this.pageAt = ring.pageStart(item.kind);
    this.restNotes();
    if (cards.isPr(item)) { this.change(cx, doc => cards.markSeen(doc, id)); return; }
    this.titleField.set_value(item.title);
    this.editor.load(item.notes ?? "");
  }

  // Review in its own worktree and space; the button shows each step meanwhile.
  review(cx, id) {
    const item = this.item(id);
    if (!cards.isPr(item) || this.reviewing[id]) return;
    this.change(cx, doc => cards.markSeen(doc, id));
    this.reviewing[id] = "Starting…";
    cx.spawn(async (cx) => {
      try {
        await reviewPr(cx, item.pr, (step) => { this.reviewing[id] = step; cx.notify(); });
      } catch (e) {
        notify({ title: `Couldn't open ${item.pr.repo}#${item.pr.number} for review`, body: String(e?.message ?? e), level: "error" });
      }
      delete this.reviewing[id];
      cx.notify();
    });
  }

  openOnGitHub(cx, id) {
    const item = this.item(id);
    if (!cards.isPr(item)) return;
    this.change(cx, doc => cards.markSeen(doc, id));
    openUrl(item.pr.url);
  }

  closeDetail(cx) {
    this.flush(cx);
    this.open = null;
    this.scheduling = null;
    this.menuOpen = false;
    this.restNotes();
    this.typing = null;
    this.focus.focus();
  }

  // Keys that move the ring, by keystroke.
  static MOVES = {
    tab: "tab", "shift-tab": "backtab",
    up: "up", k: "up", down: "down", j: "down",
    left: "left", h: "left", right: "right", l: "right",
  };

  onKey(e, cx) {
    const k = e.keystroke;
    const handled = () => { cx.stop_propagation(); cx.notify(); };
    if (this.scheduling) { if (this.onCalendarKey(k, cx)) handled(); return; }
    if (this.menuOpen) { if (this.onMenuKey(k, cx)) handled(); return; }
    if (this.typing === "notes") {
      if (k === "cmd-enter") this.leaveNotes(cx);
      // Tab in Normal leaves the notes for the next area; in Insert it indents.
      else if ((k === "tab" || k === "shift-tab") && this.editor.mode === "normal") {
        this.leaveNotes(cx);
        this.pageAt = ring.pageMove(this.pageAt, AttentionView.MOVES[k]);
      } else if (!this.editor.key(e, cx)) return;
      handled();
      return;
    }
    if (this.typing) {
      const tab = k === "tab" || k === "shift-tab";
      if (k !== "escape" && !tab) return;
      const field = this.typing;
      if (field === "add") this.input.blur();
      if (field === "title") this.titleField.blur();
      this.flush(cx);
      this.focus.focus();
      if (tab && field === "add") this.at = ring.listMove(this.areas(), { area: "add" }, AttentionView.MOVES[k]);
      if (tab && field === "title") this.pageAt = ring.pageMove({ area: "title", index: 0 }, AttentionView.MOVES[k]);
      handled();
      return;
    }
    if (this.open) { if (this.onPageKey(k, cx)) handled(); return; }
    if (this.onListKey(k, cx)) handled();
  }

  // Keys on the list, when no field has the keyboard.
  onListKey(k, cx) {
    const move = AttentionView.MOVES[k];
    if (move) { this.at = ring.listMove(this.areas(), this.at, move); return true; }
    this.at = ring.listNormal(this.areas(), this.at);
    const id = this.selected;
    const item = this.item(id);
    switch (k) {
      case "enter": case "space": this.activate(cx); break;
      case "escape": if (!item || this.at.control === "title") return false; this.at = { ...this.at, control: "title" }; break;
      case "alt-up": case "alt-k": if (item) this.change(cx, doc => cards.move(doc, id, -1, this.today)); break;
      case "alt-down": case "alt-j": if (item) this.change(cx, doc => cards.move(doc, id, 1, this.today)); break;
      case "x": if (item) this.change(cx, doc => cards.toggle(doc, id)); break;
      case "backspace": case "delete": if (item) this.removeItem(cx, id); break;
      case "s": if (item) this.openSchedule(id, "row"); break;
      case "o": if (item) this.openDetail(cx, id); break;
      case "e": if (cards.isTodo(item)) { this.openDetail(cx, id); this.titleField.focus(); } break;
      case "r": if (cards.isPr(item)) this.review(cx, id); break;
      case "g": if (cards.isPr(item)) this.openOnGitHub(cx, id); break;
      case "n": case "/": this.input.focus(); break;
      default: return false;
    }
    return true;
  }

  // Enter or space on the list's ring.
  activate(cx) {
    const { area, id, control } = this.at;
    if (area === "add") return this.input.focus();
    if (control === "check") this.change(cx, doc => cards.toggle(doc, id));
    if (control === "title") this.openDetail(cx, id);
    if (control === "review") this.review(cx, id);
    if (control === "schedule") this.openSchedule(id, "row");
    if (control === "delete") this.removeItem(cx, id);
  }

  // Keys on a card's page, when no field has the keyboard.
  onPageKey(k, cx) {
    const id = this.open;
    const item = this.item(id);
    const todo = cards.isTodo(item);
    const move = AttentionView.MOVES[k];
    if (move) {
      const next = ring.pageMove(this.pageAt, move, item?.kind);
      if (next) this.pageAt = next;
      else this.closeDetail(cx);
      return true;
    }
    switch (k) {
      case "enter": case "space": this.activatePage(cx); break;
      case "escape": case "backspace": this.closeDetail(cx); break;
      case "x": if (todo) this.change(cx, doc => cards.toggle(doc, id)); break;
      case "s": this.openSchedule(id, "page"); break;
      case "e": if (todo) this.titleField.focus(); break;
      case "i": if (todo) this.enterNotes(cx); break;
      case "r": if (!todo) this.review(cx, id); break;
      case "g": if (!todo) this.openOnGitHub(cx, id); break;
      default: return false;
    }
    return true;
  }

  activatePage(cx) {
    const id = this.open;
    switch (ring.pageControl(this.pageAt, this.item(id)?.kind)) {
      case "back": this.closeDetail(cx); break;
      case "review": this.review(cx, id); break;
      case "github": this.openOnGitHub(cx, id); break;
      case "more": this.menuOpen = true; break;
      case "title": this.titleField.focus(); break;
      case "date": this.openSchedule(id, "page"); break;
      case "status": this.change(cx, doc => cards.toggle(doc, id)); break;
      case "notes": this.enterNotes(cx); break;
    }
  }

  // Keys while the schedule calendar is open: Tab between the quick picks and the
  // month, the ring through them, Enter or space picks, Esc closes.
  onCalendarKey(k, cx) {
    const id = this.scheduling.slice(this.scheduling.indexOf(":") + 1);
    if (k === "escape") { this.scheduling = null; return true; }
    const move = AttentionView.MOVES[k];
    if (move) {
      this.cal = ring.calMove(this.cal, move, this.today);
      this.showMonth(this.cal.day);
      return true;
    }
    if (k === "enter" || k === "space") {
      this.pick(cx, id, this.cal.zone === "quick" ? this.quickPicks()[this.cal.quick][1] : this.cal.day);
      return true;
    }
    return true;
  }

  // The "⋯" menu holds one entry, so the ring stays on it.
  onMenuKey(k, cx) {
    if (k === "escape") { this.menuOpen = false; return true; }
    if (k === "enter" || k === "space") { this.menuOpen = false; this.removeItem(cx, this.open); }
    return true;
  }

  removeItem(cx, id) {
    if (this.selected === id) {
      const areas = this.areas();
      const next = ring.listMove(areas, this.at, "down");
      this.at = next.id !== id ? next : ring.listMove(areas, this.at, "up");
    }
    if (this.open === id) { this.open = null; this.restNotes(); this.typing = null; this.focus.focus(); }
    // A PR card is dismissed: it stays away until the PR gets a new commit.
    this.change(cx, doc => cards.dismiss(doc, id));
  }

  openSchedule(id, where) {
    const item = this.item(id);
    this.scheduling = `${where}:${id}`;
    if (where === "row") this.at = { ...ring.listNormal(this.areas(), { area: "today", id }), control: "schedule" };
    else this.pageAt = { area: "props", index: 0 };
    const date = item && item.date > this.today ? item.date : null;
    this.calendar.set_value(date);
    this.cal = { zone: "grid", quick: 0, day: date ?? this.today };
    this.showMonth(this.cal.day);
  }

  showMonth(day) {
    const [y, m] = day.split("-").map(Number);
    const at = () => this.calendar.year() * 12 + this.calendar.month();
    for (let i = 0; i < 240 && at() < y * 12 + m; i++) this.calendar.next_month();
    for (let i = 0; i < 240 && at() > y * 12 + m; i++) this.calendar.prev_month();
  }

  quickPicks() {
    return [["Today", this.today], ["Tomorrow", cards.addDays(this.today, 1)], ["Next Monday", cards.nextMonday(this.today)]];
  }

  pick(cx, id, date) {
    this.scheduling = null;
    this.change(cx, doc => cards.schedule(doc, id, date));
  }

  // While a row is dragged, its group is drawn in the order it would drop in.
  previewed(list, key) {
    const d = this.drag;
    if (!d || d.group !== key || d.to === d.from) return list;
    const next = list.filter(i => i.id !== d.id);
    next.splice(d.to, 0, list[d.from]);
    return next;
  }

  startDrag(e, item, list, key) {
    this.drag = { id: item.id, group: key, from: list.indexOf(item), to: list.indexOf(item), y: e.position.y, heights: list.map(rowHeight) };
    // Open and done rows stay on their side of the group.
    const kind = list.filter(i => i.done === item.done);
    this.drag.min = list.indexOf(kind[0]);
    this.drag.max = list.indexOf(kind.at(-1));
    this.selected = item.id;
  }

  onDragMove(e, cx) {
    const d = this.drag;
    if (!d) return;
    if (e.pressed_button !== "left") { this.drag = null; cx.notify(); return; }
    const zoom = Number(settings().zoom ?? 1) || 1;
    const to = clamp(ring.dropIndex(d.heights, d.from, (e.position.y - d.y) / zoom), d.min, d.max);
    if (to !== d.to) { d.to = to; cx.notify(); }
  }

  onDragEnd(_e, cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.to !== d.from) this.change(cx, doc => cards.moveTo(doc, d.id, d.to, this.today));
    else cx.notify();
  }

  iconButton(t, id, icon, label, action, on = false) {
    return ringed(div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer(), on, t)
      .text_color(on ? t.foreground : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(label)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(icon).size(13));
  }

  // In a 21px box that carries the ring, around the box's own border.
  checkbox(t, item, where, on = false) {
    const box = div().size(15).flex_none().flex().items_center().justify_center()
      .rounded(4).border(1)
      .border_color(item.done ? t.accent : t.input).bg(item.done ? t.accent : t.background)
      .text_color(t.accent_foreground)
      .when(item.done, el => el.child(svg(`${ICON}/check.svg`).size(11)));
    return ringed(div().id(`todo-check-${where}-${item.id}`).size(21).flex_none().flex().items_center().justify_center()
      .rounded(6).cursor_pointer(), on, t)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (where === "row") this.at = { ...ring.listNormal(this.areas(), { area: "today", id: item.id }), control: "check" };
        this.change(cx, doc => cards.toggle(doc, item.id));
      })
      .child(box);
  }

  calendarView(t, item) {
    const grid = this.calendar.month_days()[0] ?? [];
    const month = this.calendar.month();
    const chosen = this.calendar.value();
    const quick = this.quickPicks();
    const quickRow = ([label, date], i) => ringed(h_flex().id(`todo-quick-${label}`).h(26).px(8).gap(8).items_center().rounded(5),
      this.cal.zone === "quick" && this.cal.quick === i, t)
      .when(this.cal.zone === "quick" && this.cal.quick === i, el => el.bg(t.hover))
      .cursor_pointer().text_size(12.5).text_color(t.foreground).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pick(cx, item.id, date); })
      .child(div().flex_1().child(label))
      .child(div().text_color(t.dim).text_size(11.5).child(dayLabel(date, "")));
    const arrow = (id, label, fn) => div().id(id).size(22).flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); fn(); cx.notify(); })
      .child(label);
    const cell = (day) => {
      const past = day < this.today;
      const inMonth = Number(day.slice(5, 7)) === month;
      const isChosen = day === chosen;
      const on = this.cal.zone === "grid" && this.cal.day === day;
      return div().id(`todo-day-${day}`).w(28).h(24).flex().items_center().justify_center().rounded(5).text_size(12)
        .text_color(isChosen ? t.accent_foreground : past ? t.dim : inMonth ? t.foreground : t.muted)
        .when(isChosen, el => el.bg(t.accent))
        .when(on && !isChosen, el => el.bg(t.hover))
        .border(1).border_color(on ? t.accent : day === this.today && !isChosen ? t.input : CLEAR)
        .when(!past, el => el.cursor_pointer().hover(s => s.bg(isChosen ? t.accent : t.hover))
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pick(cx, item.id, day); }))
        .child(String(Number(day.slice(8))));
    };
    return v_flex().w(220).p(6).gap(2).rounded(10).border(1).border_color(t.border).bg(t.popover)
      .on_mouse_down("left", stop)
      .children(quick.map(quickRow))
      .child(div().h(1).my(4).bg(t.border))
      .child(h_flex().px(2).items_center()
        .child(arrow("todo-cal-prev", "‹", () => this.calendar.prev_month()))
        .child(div().flex_1().text_center().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`${MONTH_NAMES[month - 1]} ${this.calendar.year()}`))
        .child(arrow("todo-cal-next", "›", () => this.calendar.next_month())))
      .child(h_flex().px(2).children((grid[0] ?? []).map(day =>
        div().w(28).h(20).flex().items_center().justify_center().text_size(11).text_color(t.dim)
          .child(DAYS[cards.weekday(day)].slice(0, 2)))))
      .children(grid.map(week => h_flex().px(2).children(week.map(cell))));
  }

  // A surface anchored to `trigger`, opened and closed on press by us rather than
  // by a Popover's click: `open` toggles it, a press outside or Esc closes it.
  anchored(id, trigger, anchor, open, toggle, close, content) {
    return Popup.new(id, trigger.on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); toggle(cx); cx.notify(); }))
      .anchor(anchor)
      .when(open, el => el.content(content().on_mouse_down_out((_e, cx) => { close(); cx.notify(); })));
  }

  // The schedule picker, on `trigger`. `where` keeps the row's and the page's apart.
  schedulePicker(t, item, where, trigger) {
    const key = `${where}:${item.id}`;
    const open = this.scheduling === key;
    return this.anchored(`todo-pop-${key}`, trigger, where === "row" ? "bottom_right" : "bottom_left", open,
      () => { if (open) this.scheduling = null; else this.openSchedule(item.id, where); },
      () => { this.scheduling = null; },
      () => this.calendarView(t, item));
  }

  row(t, item, list, key) {
    const dragging = this.drag?.id === item.id;
    const opened = this.open === item.id;
    // The ring's control in this row, if it's here: the title rings the whole row.
    const on = this.at?.id === item.id ? this.at.control : null;
    const selected = on != null || dragging;
    const showActions = this.hovered === item.id || this.scheduling === `row:${item.id}` || selected;
    const scheduleButton = this.schedulePicker(t, item, "row",
      ringed(div().id(`todo-sched-${item.id}`).size(22).flex_none().flex().items_center().justify_center().rounded(5), on === "schedule", t)
        .cursor_pointer().text_color(on === "schedule" ? t.foreground : t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Schedule")
        .child(svg(`${ICON}/calendar.svg`).size(13)));
    const pr = cards.isPr(item);
    const height = rowHeight(item);
    return ringed(h_flex().id(`todo-${item.id}`).h(height).flex_none().pl(4).pr(8).gap(6).items_center().rounded(6), on === "title" || dragging, t)
      .cursor_pointer()
      .when(opened, el => el.bg(t.selected))
      .when(selected && !opened, el => el.bg(t.hover))
      .when(dragging, el => el.bg(t.selected))
      .on_hover((hovered, cx) => {
        if (hovered) this.hovered = item.id;
        else if (this.hovered === item.id) this.hovered = null;
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => { this.selected = item.id; this.focus.focus(); cx.notify(); })
      .on_click((_e, cx) => { this.openDetail(cx, item.id); cx.notify(); })
      .child(div().id(`todo-grip-${item.id}`).w(14).h(height).flex_none().flex().items_center().justify_center()
        .text_color(t.dim).cursor_grab().when(!showActions && !dragging, el => el.invisible())
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.startDrag(e, item, list, key);
          this.focus.focus();
          cx.notify();
        })
        .on_click(stop)
        .child(svg(`${ICON}/grip.svg`).size(12)))
      .when(!pr, el => el
        .child(this.checkbox(t, item, "row", on === "check"))
        .child(div().flex_1().min_w(0).truncate().text_size(12.8)
          .text_color(item.done ? t.dim : t.foreground).when(item.done, el => el.line_through())
          .child(item.title))
        .when(Boolean(item.notes), el => el.child(svg(`${ICON}/notes.svg`).size(12).flex_none().text_color(t.dim))))
      .when(pr, el => el.child(this.prMarker(t, item.pr)).child(this.prSummary(t, item)))
      .when(key === "upcoming", el => el.child(div().flex_none().text_size(11.5).text_color(t.muted)
        .child(dayLabel(item.date, this.today))))
      .when(pr && Boolean(this.reviewing[item.id]), el => el.child(this.reviewStatus(t, item.id)))
      .when(showActions && !dragging, el => el
        .when(pr && !this.reviewing[item.id], el => el.child(this.iconButton(t, `todo-review-${item.id}`, `${ICON}/eye.svg`,
          "Review in a worktree (r)", (cx) => this.review(cx, item.id), on === "review")))
        .child(scheduleButton)
        .child(this.iconButton(t, `todo-rm-${item.id}`, `${ICON}/close.svg`, pr ? "Dismiss until new commits" : "Delete",
          (cx) => this.removeItem(cx, item.id), on === "delete")));
  }

  // A PR card's type mark, where a todo has its checkbox: the PR icon, muted for a draft.
  prMarker(t, pr) {
    return div().size(21).flex_none().flex().items_center().justify_center()
      .text_color(pr.draft ? t.dim : t.done)
      .child(svg(`${ICON}/pr.svg`).size(14));
  }

  // The title with New until the card is visited, over repo#n · author · age and why it's here.
  prSummary(t, item) {
    const pr = item.pr;
    return v_flex().flex_1().min_w(0).gap(2)
      .child(h_flex().min_w(0).gap(6).items_center()
        .child(div().min_w(0).truncate().text_size(12.8).text_color(t.foreground).child(pr.title))
        .when(!item.seen, el => el.child(div().flex_none().h(16).px(5).flex().items_center().rounded(4)
          .bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold().child("New"))))
      .child(h_flex().min_w(0).gap(6).items_center().text_size(11.5).text_color(t.dim)
        .child(div().flex_none().child(`${pr.repo}#${pr.number} · ${pr.author} · ${ago(Date.parse(pr.created_at))}`))
        .children((pr.reasons ?? []).slice(0, 2).map(r => this.chip(t, r.label))));
  }

  chip(t, label) {
    return div().flex_none().h(16).px(5).flex().items_center().rounded(4).bg(t.hover)
      .text_size(10.5).text_color(t.muted).child(label);
  }

  // The step a Review is at ("Cloning…"), with a spinner, in place of its button.
  reviewStatus(t, id) {
    return h_flex().flex_none().gap(5).items_center().text_size(11.5).text_color(t.working)
      .child(svg(`${ICON}/spinner.svg`).size(11).spin(900))
      .child(this.reviewing[id]);
  }

  section(t, title, list, key, empty) {
    const shown = this.previewed(list, key);
    return v_flex().gap(0)
      .child(h_flex().h(24).px(8).items_center().gap(6).text_size(11.5).font_semibold().text_color(t.muted)
        .child(title)
        .child(div().text_color(t.dim).font_normal().child(String(list.filter(i => !i.done).length || ""))))
      .when(!list.length && Boolean(empty), el => el.child(div().h(ROW_H).px(8).flex().items_center()
        .text_size(12.5).text_color(t.dim).child(empty)))
      .children(shown.map(item => this.row(t, item, list, key)));
  }

  list(t) {
    const g = cards.groups(this.doc, this.today);
    // A row that went (deleted, done elsewhere) hands the ring on before it's drawn.
    this.at = ring.listNormal(ring.listAreas(g), this.at);
    return v_flex().id("tasks-list").flex_1().min_w(0).gap(6)
      .child(h_flex().h(30).flex_none().px(8).gap(8).items_center().rounded(6).border(1)
        .border_color(this.typing === "add" || this.at.area === "add" ? t.accent : t.input).bg(t.surface)
        .child(svg(`${ICON}/plus.svg`).size(13).flex_none().text_color(t.dim))
        .child(Input.new(this.input).flex_1().min_w(0).text_size(12.8)))
      .child(this.section(t, "Today", g.today, "today", "Nothing for today"))
      .when(g.upcoming.length > 0, el => el.child(this.section(t, "Upcoming", g.upcoming, "upcoming", null)));
  }

  property(t, icon, label, value) {
    return h_flex().h(32).flex_none().gap(4).items_center()
      .child(h_flex().w(140).flex_none().gap(8).px(6).items_center().text_size(13).text_color(t.muted)
        .child(svg(`${ICON}/${icon}.svg`).size(14).flex_none())
        .child(label))
      .child(div().flex_1().min_w(0).child(value));
  }

  // A property value that can be clicked, drawn as Notion draws them: bare until hovered.
  propertyButton(t, id, children, on = false) {
    return ringed(h_flex().id(id).h(28).px(6).gap(6).items_center().rounded(5).cursor_pointer(), on, t)
      .text_size(13).text_color(t.foreground).hover(s => s.bg(t.hover))
      .children(children);
  }

  // The page's "⋯" menu, where destructive actions live.
  // Its one entry wears the ring while it's open.
  pageMenu(t, item, on) {
    const entry = (id, label, color, action) => ringed(h_flex().id(id).h(28).px(8).gap(8).items_center().rounded(5), true, t)
      .bg(t.hover).cursor_pointer().text_size(13).text_color(color)
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.menuOpen = false; action(cx); cx.notify(); })
      .child(label);
    const open = Boolean(this.menuOpen);
    const pr = cards.isPr(item);
    return this.anchored("todo-page-menu",
      ringed(div().id("todo-page-more").size(26).flex().items_center().justify_center().rounded(5).cursor_pointer(), on, t)
        .text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("More")
        .child(svg(`${ICON}/ellipsis.svg`).size(15)),
      "bottom_right", open,
      () => { this.menuOpen = !open; this.pageAt = { area: "bar", index: ring.PAGE_AREAS[item.kind ?? "todo"].bar.indexOf("more") }; },
      () => { this.menuOpen = false; },
      () => v_flex().w(200).p(4).gap(2).rounded(8).border(1).border_color(t.border).bg(t.popover)
        .child(entry("todo-menu-delete", pr ? "Dismiss until new commits" : "Delete task", t.blocked, (cx) => this.removeItem(cx, item.id))));
  }

  // "‹ Needs your attention", on press: a focused editor can keep the release for its own selection.
  backButton(t, on) {
    return this.propertyButton(t, "todo-back", [svg(`${ICON}/chevron-left.svg`).size(14).text_color(t.muted), "Needs your attention"], on)
      .text_color(on ? t.foreground : t.muted).tooltip("Back to the list (Esc)")
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.closeDetail(cx); cx.notify(); });
  }

  // The Date property: the day (today for one that rolled in), opening the schedule picker.
  dateProperty(t, item, on) {
    const date = item.date < this.today ? this.today : item.date;
    return this.schedulePicker(t, item, "page",
      this.propertyButton(t, `todo-pdate-${item.id}`, [dayLabel(date, this.today),
        ...(date.slice(0, 4) === this.today.slice(0, 4) ? [] : [div().text_color(t.dim).child(date.slice(0, 4))])], on));
  }

  text(t, value) {
    return div().px(6).text_size(13).text_color(t.foreground).truncate().child(value);
  }

  // A PR as a page: its facts and why it's here, then its description as Markdown.
  prPage(t, item) {
    const pr = item.pr;
    const on = ring.pageControl(this.pageAt, "pr");
    const step = this.reviewing[item.id];
    const review = ringed(h_flex().id("todo-page-review").h(26).px(10).gap(6).items_center().rounded(6), on === "review", t)
      .bg(t.solid).text_color(t.solid_foreground).text_size(12.5).font_semibold()
      .when(!step, el => el.cursor_pointer().tooltip("Check it out in a worktree and open Review (r)")
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pageAt = { area: "bar", index: 1 }; this.review(cx, item.id); cx.notify(); }))
      .child(step ? svg(`${ICON}/spinner.svg`).size(12).spin(900) : svg(`${ICON}/eye.svg`).size(13))
      .child(step ?? "Review");
    const github = ringed(h_flex().id("todo-page-github").h(26).px(8).gap(6).items_center().rounded(6).cursor_pointer(), on === "github", t)
      .text_size(12.5).text_color(on === "github" ? t.foreground : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip("Open on GitHub (g)")
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pageAt = { area: "bar", index: 2 }; this.openOnGitHub(cx, item.id); cx.notify(); })
      .child(svg(`${ICON}/external.svg`).size(13)).child("GitHub");
    const updated = Date.parse(pr.updated_at);
    return v_flex().id("tasks-page").relative().size_full().gap(0)
      .child(h_flex().h(30).flex_none().gap(4).items_center()
        .child(this.backButton(t, on === "back"))
        .child(div().flex_1())
        .child(review)
        .child(github)
        .child(this.pageMenu(t, item, on === "more")))
      .child(v_flex().id("todo-pr-scroll").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().w_full().max_w(760).mx_auto().px(28).pt(18).pb(28).gap(0)
          .child(h_flex().flex_none().mb(4).gap(8).items_center().text_size(13).text_color(t.muted)
            .child(this.prMarker(t, pr))
            .child(`${pr.repo}#${pr.number}`)
            .when(pr.draft, el => el.child(this.chip(t, "Draft"))))
          .child(div().flex_none().mb(10).text_size(24).font_bold().text_color(t.foreground).child(pr.title))
          .child(this.property(t, "calendar", "Date", this.dateProperty(t, item, on === "date")))
          .child(this.property(t, "user", "Author", this.text(t, pr.author)))
          .child(this.property(t, "branch", "Branch", this.text(t, `${pr.head_repo && pr.head_repo !== pr.repo ? `${pr.head_repo.split("/")[0]}:` : ""}${pr.head_ref} → ${pr.base_ref}`)))
          .child(this.property(t, "diff", "Changes", h_flex().px(6).gap(6).text_size(13)
            .child(div().text_color(t.done).child(`+${pr.additions}`))
            .child(div().text_color(t.blocked).child(`−${pr.deletions}`))
            .child(div().text_color(t.muted).child(`${pr.changed_files} ${pr.changed_files === 1 ? "file" : "files"}`))))
          .child(this.property(t, "clock", "Updated", this.text(t, Number.isFinite(updated) ? momentLabel(updated, this.today) : "")))
          .child(this.property(t, "sparkle", "Why", h_flex().px(6).gap(4).flex_wrap()
            .children((pr.reasons ?? []).map(r => this.chip(t, r.label)))
            .child(div().text_size(11.5).text_color(t.dim).child(`score ${pr.score}`))))
          .child(div().h(1).flex_none().my(14).bg(t.border))
          .child(pr.body?.trim()
            ? div().text_size(13.5).text_color(t.foreground)
              .child(TextView.markdown(`todo-pr-body-${item.id}`, pr.body).selectable(true).on_link_click((url) => openUrl(url)))
            : div().text_size(13.5).text_color(t.dim).child("No description."))));
  }

  // A task as a page: the title, its properties, then its notes as Markdown.
  page(t, item) {
    const on = ring.pageControl(this.pageAt, "todo");
    const dateValue = this.dateProperty(t, item, on === "date");
    const status = this.propertyButton(t, `todo-pstatus-${item.id}`, [
      h_flex().h(22).px(8).gap(6).items_center().rounded(11).text_size(12.5)
        .bg(item.done ? t.accent : t.hover).text_color(item.done ? t.accent_foreground : t.foreground)
        .child(div().size(7).rounded(4).bg(item.done ? t.accent_foreground : t.dim))
        .child(item.done ? "Done" : "To do"),
    ], on === "status").on_mouse_down("left", (_e, cx) => {
      cx.stop_propagation();
      this.pageAt = { area: "props", index: 1 };
      this.change(cx, doc => cards.toggle(doc, item.id));
    });
    const notesActive = this.typing === "notes";
    const empty = !this.editor.text && !notesActive;
    const keys = this.editor.keysView(t);
    return v_flex().id("tasks-page").relative().size_full().gap(0)
      .child(h_flex().h(30).flex_none().gap(4).items_center()
        // On press, not click: a focused editor can keep the release for its own selection.
        .child(this.backButton(t, on === "back"))
        .child(div().flex_1())
        .child(this.pageMenu(t, item, on === "more")))
      .child(v_flex().flex_1().min_h(0).w_full().max_w(760).mx_auto().px(28).pt(18).gap(0)
        .child(ringed(h_flex().flex_none().mb(10).rounded(6), on === "title", t)
          .child(Input.new(this.titleField).flex_1().min_w(0).text_size(28).font_bold().text_color(t.foreground)))
        .child(this.property(t, "calendar", "Date", dateValue))
        .child(this.property(t, "circle-check", "Status", status))
        .child(this.property(t, "clock", "Created", div().px(6).text_size(13).text_color(t.foreground)
          .child(momentLabel(item.created_at, this.today))))
        .when(Boolean(item.done && item.done_at), el => el.child(this.property(t, "check-square", "Completed",
          div().px(6).text_size(13).text_color(t.foreground).child(momentLabel(item.done_at, this.today)))))
        .child(div().h(1).flex_none().my(14).bg(t.border))
        .child(ringed(v_flex().flex_1().min_h(160).relative().rounded(6), on === "notes" && !notesActive, t)
          .child(this.editor.view(t))
          .when(empty, el => el.child(div().id("todo-notes-hint").absolute().top(0).left(0).right(0).h(26)
            .flex().items_center().text_size(14).text_color(t.dim).cursor_text()
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.enterNotes(cx); })
            .child("Add notes… type / for blocks, or start a line with # - [] > ```")))
          .when(notesActive, el => el.child(div().absolute().bottom(6).right(0).px(6).rounded(4).bg(t.raised)
            .text_size(11).font_semibold().text_color(this.editor.mode === "insert" ? t.accent : t.muted)
            .child(this.editor.modeText())))))
      .when(Boolean(keys), el => el.child(div().absolute().top(36).right(8).child(keys)));
  }

  render() {
    const t = theme();
    const item = this.open ? this.item(this.open) : null;
    return v_flex().id("tasks").size_full().p(6)
      .key_context("DashboardAttention").track_focus(this.focus)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_key_up((e) => { if (this.typing === "notes") this.editor.keyUp(e); })
      .on_window_mouse_move((e, cx) => this.onDragMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.onDragEnd(e, cx))
      .child(!item ? this.list(t) : cards.isPr(item) ? this.prPage(t, item) : this.page(t, item));
  }
}

export const attention = {
  id: ID,
  title: "Needs your attention",
  icon: `${ICON}/inbox.svg`,
  view: AttentionView,
  // PRs waiting on my review, polled in work hours from app start (the background copy).
  job: {
    kind: "command", argv: ["jobs/prs-review.sh"], every: "5m", days: "weekdays", hours: "09:00-19:00",
    online: "api.github.com", timeout: "120s", background: true,
  },
  // Each fetch folds into the cards; the unseen count goes on the Dashboard icon.
  sync: async (state) => {
    if (!Array.isArray(state.data)) return;
    const doc = await updateDoc(DOC, EMPTY, doc => cards.reconcilePrs(doc, state.data, cards.localDay()));
    publishBadge(ID, cards.unseen(doc) || null);
  },
};
