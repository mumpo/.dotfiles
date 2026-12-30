// Tasks: local todos for the day (specs/tasks.md). A `view` widget: it owns its
// document (state/dashboard/todos.json) through kit/store.js and has no job.
// Today holds what's due today or earlier, then what was done today; Upcoming
// holds what's scheduled later. Drag a row by its grip, or alt+↑/↓, to reorder.
// Clicking a row opens it as a page in place of the list, laid out like a Notion
// database item: the title, its properties, then its notes in the Markdown
// editor the Markdown tab uses (editor/, synced from mods/markdown/editor).

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, CalendarState, Input, InputState, Popup } from "gpui-base";
import { checking, theme, watchFolder } from "herdr";
import { MarkdownEditor } from "../editor/editor.js";
import { STATE } from "../kit/jobs.js";
import { readDoc, updateDoc } from "../kit/store.js";
import * as todos from "../kit/todos.js";

const DOC = "todos";
const EMPTY = { items: [] };
const ROW_H = 30;
const ICON = "mods/dashboard/icons";
// The runtime's toLocaleDateString ignores its options.
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const stop = (_e, cx) => cx.stop_propagation();
const pad = (n) => String(n).padStart(2, "0");

function dayLabel(day, today) {
  if (day === today) return "Today";
  if (day === todos.addDays(today, 1)) return "Tomorrow";
  const [, m, d] = day.split("-").map(Number);
  return `${DAYS[todos.weekday(day)]} ${d} ${MONTHS[m - 1]}`;
}

function momentLabel(ms, today) {
  const d = new Date(ms);
  const day = todos.localDay(ms);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${dayLabel(day, today)} ${time}`;
}

export class TasksView extends View {
  init(_props, cx) {
    this.doc = EMPTY;
    this.today = todos.localDay();
    this.selected = null;
    this.hovered = null;
    this.scheduling = null;
    this.drag = null;
    this.open = null;
    this.typing = null;
    this.menuOpen = false;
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
      onActivate: () => { this.typing = "notes"; this.editor.active = true; },
    });
    this.editor.active = false;
    this.calendar = CalendarState.new();
    this.input = InputState.new({ placeholder: "Add a task…" });
    this.input.on("submit", (_e, cx) => {
      const title = this.input.value();
      if (!title.trim()) return;
      this.input.set_value("");
      this.change(cx, doc => todos.add(doc, title, this.today));
    });
    this.titleField = InputState.new({ placeholder: "Untitled" });
    this.titleField.on("submit", (_e, cx) => { this.flush(cx); this.enterNotes(cx); });
    this.trackTyping(this.input, "add");
    this.trackTyping(this.titleField, "title");
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.doc = await readDoc(DOC, EMPTY);
      cx.notify();
      for (;;) {
        const changed = await watchFolder(STATE());
        if (changed.some(path => path === STATE() || path.endsWith(`/${DOC}.json`))) {
          this.doc = await readDoc(DOC, EMPTY);
          if (this.open && !this.item(this.open)) { this.open = null; this.restNotes(); }
          cx.notify();
        }
      }
    });
    // Notes are saved a moment after typing stops, and on blur.
    cx.timer.every(1000, (cx) => this.flush(cx));
    // Past days roll into Today at midnight.
    cx.timer.every(60_000, (cx) => {
      const today = todos.localDay();
      if (today !== this.today) { this.today = today; cx.notify(); }
    });
  }

  item(id) {
    return this.doc.items.find(i => i.id === id) ?? null;
  }

  trackTyping(state, name) {
    state.on("focus", (_e, cx) => { this.typing = name; cx.notify(); });
    state.on("blur", (_e, cx) => {
      if (this.typing === name) this.typing = null;
      this.flush(cx);
      cx.notify();
    });
  }

  // The notes take the keys, typing at their end.
  enterNotes(cx) {
    this.typing = "notes";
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
    this.doc = fn(this.doc);
    cx.notify();
    cx.spawn(async (cx) => {
      this.doc = await updateDoc(DOC, EMPTY, doc => todos.prune(fn(doc)));
      cx.notify();
    });
  }

  // Writes what the detail fields hold, if it differs from the document.
  flush(cx) {
    const item = this.open && this.item(this.open);
    if (!item) return;
    const id = item.id;
    const title = this.titleField.value().trim();
    const notes = this.editor.text;
    const titleChanged = title && title !== item.title;
    const notesChanged = notes.trim() ? notes !== item.notes : item.notes != null;
    if (!titleChanged && !notesChanged) return;
    this.change(cx, doc => {
      let next = doc;
      if (titleChanged) next = todos.rename(next, id, title);
      if (notesChanged) next = todos.setNotes(next, id, notes);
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
    this.titleField.set_value(item.title);
    this.restNotes();
    this.editor.load(item.notes ?? "");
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

  visible() {
    const g = todos.groups(this.doc, this.today);
    return [...g.today, ...g.upcoming];
  }

  select(delta) {
    const list = this.visible();
    if (!list.length) return;
    const at = list.findIndex(i => i.id === this.selected);
    this.selected = list[at < 0 ? (delta > 0 ? 0 : list.length - 1) : clamp(at + delta, 0, list.length - 1)].id;
  }

  onKey(e, cx) {
    if (e.keystroke === "escape" && (this.scheduling || this.menuOpen)) {
      this.scheduling = null;
      this.menuOpen = false;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.typing === "notes") {
      if (e.keystroke === "cmd-enter") this.leaveNotes(cx);
      else if (!this.editor.key(e, cx)) return;
      cx.stop_propagation();
      return;
    }
    if (this.typing) {
      if (e.keystroke === "escape") {
        if (this.typing === "add") this.input.blur();
        if (this.typing === "title") this.titleField.blur();
        this.flush(cx);
        this.focus.focus();
        cx.stop_propagation();
        cx.notify();
      }
      return;
    }
    if (this.open) return this.onPageKey(e, cx);
    const id = this.selected;
    const item = this.item(id);
    switch (e.keystroke) {
      case "up": case "k": this.select(-1); break;
      case "down": case "j": this.select(1); break;
      case "alt-up": case "alt-k": if (item) this.change(cx, doc => todos.move(doc, id, -1, this.today)); break;
      case "alt-down": case "alt-j": if (item) this.change(cx, doc => todos.move(doc, id, 1, this.today)); break;
      case "space": case "x": if (item) this.change(cx, doc => todos.toggle(doc, id)); break;
      case "backspace": case "delete": if (item) this.removeItem(cx, id); break;
      case "s": if (item) this.openSchedule(id, "row"); break;
      case "enter": case "o": if (item) this.openDetail(cx, id); break;
      case "e": if (item) { this.openDetail(cx, id); this.titleField.focus(); } break;
      case "n": case "/": this.input.focus(); break;
      default: return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  // Keys on a task's page, when no field has the keyboard.
  onPageKey(e, cx) {
    const id = this.open;
    switch (e.keystroke) {
      case "escape": case "backspace": case "left": case "h": this.closeDetail(cx); break;
      case "space": case "x": this.change(cx, doc => todos.toggle(doc, id)); break;
      case "s": this.openSchedule(id, "page"); break;
      case "e": this.titleField.focus(); break;
      case "enter": case "i": this.enterNotes(cx); break;
      default: return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  removeItem(cx, id) {
    if (this.selected === id) { this.select(1); if (this.selected === id) this.select(-1); }
    if (this.selected === id) this.selected = null;
    if (this.open === id) { this.open = null; this.restNotes(); this.typing = null; this.focus.focus(); }
    this.change(cx, doc => todos.remove(doc, id));
  }

  openSchedule(id, where) {
    const item = this.item(id);
    this.scheduling = `${where}:${id}`;
    this.selected = id;
    this.calendar.set_value(item && item.date > this.today ? item.date : null);
  }

  pick(cx, id, date) {
    this.scheduling = null;
    this.change(cx, doc => todos.schedule(doc, id, date));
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
    this.drag = { id: item.id, group: key, from: list.indexOf(item), to: list.indexOf(item), y: e.position.y };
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
    const to = clamp(d.from + Math.round((e.position.y - d.y) / zoom / ROW_H), d.min, d.max);
    if (to !== d.to) { d.to = to; cx.notify(); }
  }

  onDragEnd(_e, cx) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    if (d.to !== d.from) this.change(cx, doc => todos.moveTo(doc, d.id, d.to, this.today));
    else cx.notify();
  }

  iconButton(t, id, icon, label, action) {
    return div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(label)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(svg(icon).size(13));
  }

  checkbox(t, item, where) {
    return div().id(`todo-check-${where}-${item.id}`).size(15).flex_none().flex().items_center().justify_center()
      .rounded(4).border(1).cursor_pointer()
      .border_color(item.done ? t.accent : t.input).bg(item.done ? t.accent : t.background)
      .text_color(t.accent_foreground).hover(s => s.border_color(t.accent))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); this.change(cx, doc => todos.toggle(doc, item.id)); })
      .when(item.done, el => el.child(svg(`${ICON}/check.svg`).size(11)));
  }

  calendarView(t, item) {
    const grid = this.calendar.month_days()[0] ?? [];
    const month = this.calendar.month();
    const chosen = this.calendar.value();
    const quick = [["Today", this.today], ["Tomorrow", todos.addDays(this.today, 1)], ["Next Monday", todos.nextMonday(this.today)]];
    const quickRow = ([label, date]) => h_flex().id(`todo-quick-${label}`).h(26).px(8).gap(8).items_center().rounded(5)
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
      return div().id(`todo-day-${day}`).w(28).h(24).flex().items_center().justify_center().rounded(5).text_size(12)
        .text_color(isChosen ? t.accent_foreground : past ? t.dim : inMonth ? t.foreground : t.muted)
        .when(isChosen, el => el.bg(t.accent))
        .when(day === this.today && !isChosen, el => el.border(1).border_color(t.input))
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
          .child(DAYS[todos.weekday(day)].slice(0, 2)))))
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
    const selected = this.selected === item.id && (this.focus.is_focused() || dragging);
    const showActions = this.hovered === item.id || this.scheduling === `row:${item.id}` || selected;
    const scheduleButton = this.schedulePicker(t, item, "row",
      div().id(`todo-sched-${item.id}`).size(22).flex_none().flex().items_center().justify_center().rounded(5)
        .cursor_pointer().text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Schedule")
        .child(svg(`${ICON}/calendar.svg`).size(13)));
    return h_flex().id(`todo-${item.id}`).h(ROW_H).flex_none().pl(4).pr(8).gap(6).items_center().rounded(6)
      .cursor_pointer()
      .when(opened, el => el.bg(t.selected))
      .when(selected && !opened, el => el.bg(t.hover))
      .when(dragging, el => el.bg(t.selected).border(1).border_color(t.accent))
      .on_hover((hovered, cx) => {
        if (hovered) this.hovered = item.id;
        else if (this.hovered === item.id) this.hovered = null;
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => { this.selected = item.id; this.focus.focus(); cx.notify(); })
      .on_click((_e, cx) => { this.openDetail(cx, item.id); cx.notify(); })
      .child(div().id(`todo-grip-${item.id}`).w(14).h(ROW_H).flex_none().flex().items_center().justify_center()
        .text_color(t.dim).cursor_grab().when(!showActions && !dragging, el => el.invisible())
        .on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.startDrag(e, item, list, key);
          this.focus.focus();
          cx.notify();
        })
        .on_click(stop)
        .child(svg(`${ICON}/grip.svg`).size(12)))
      .child(this.checkbox(t, item, "row"))
      .child(div().flex_1().min_w(0).truncate().text_size(12.8)
        .text_color(item.done ? t.dim : t.foreground).when(item.done, el => el.line_through())
        .child(item.title))
      .when(Boolean(item.notes), el => el.child(svg(`${ICON}/notes.svg`).size(12).flex_none().text_color(t.dim)))
      .when(key === "upcoming", el => el.child(div().flex_none().text_size(11.5).text_color(t.muted)
        .child(dayLabel(item.date, this.today))))
      .when(showActions && !dragging, el => el
        .child(scheduleButton)
        .child(this.iconButton(t, `todo-rm-${item.id}`, `${ICON}/close.svg`, "Delete", (cx) => this.removeItem(cx, item.id))));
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
    const g = todos.groups(this.doc, this.today);
    return v_flex().id("tasks-list").flex_1().min_w(0).gap(6)
      .child(h_flex().h(30).flex_none().px(8).gap(8).items_center().rounded(6).border(1)
        .border_color(this.typing === "add" ? t.accent : t.input).bg(t.surface)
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
  propertyButton(t, id, children) {
    return h_flex().id(id).h(28).px(6).gap(6).items_center().rounded(5).cursor_pointer()
      .text_size(13).text_color(t.foreground).hover(s => s.bg(t.hover))
      .children(children);
  }

  // The page's "⋯" menu, where destructive actions live.
  pageMenu(t, item) {
    const entry = (id, label, color, action) => h_flex().id(id).h(28).px(8).gap(8).items_center().rounded(5)
      .cursor_pointer().text_size(13).text_color(color).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.menuOpen = false; action(cx); cx.notify(); })
      .child(label);
    const open = Boolean(this.menuOpen);
    return this.anchored("todo-page-menu",
      div().id("todo-page-more").size(26).flex().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("More")
        .child(svg(`${ICON}/ellipsis.svg`).size(15)),
      "bottom_right", open,
      () => { this.menuOpen = !open; },
      () => { this.menuOpen = false; },
      () => v_flex().w(180).p(4).gap(2).rounded(8).border(1).border_color(t.border).bg(t.popover)
        .child(entry("todo-menu-delete", "Delete task", t.blocked, (cx) => this.removeItem(cx, item.id))));
  }

  // A task as a page: the title, its properties, then its notes as Markdown.
  page(t, item) {
    const date = item.date < this.today ? this.today : item.date;
    const dateValue = this.schedulePicker(t, item, "page",
      this.propertyButton(t, `todo-pdate-${item.id}`, [dayLabel(date, this.today),
        ...(date.slice(0, 4) === this.today.slice(0, 4) ? [] : [div().text_color(t.dim).child(date.slice(0, 4))])]));
    const status = this.propertyButton(t, `todo-pstatus-${item.id}`, [
      h_flex().h(22).px(8).gap(6).items_center().rounded(11).text_size(12.5)
        .bg(item.done ? t.accent : t.hover).text_color(item.done ? t.accent_foreground : t.foreground)
        .child(div().size(7).rounded(4).bg(item.done ? t.accent_foreground : t.dim))
        .child(item.done ? "Done" : "To do"),
    ]).on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.change(cx, doc => todos.toggle(doc, item.id)); });
    const notesActive = this.typing === "notes";
    const empty = !this.editor.text && !notesActive;
    const keys = this.editor.keysView(t);
    return v_flex().id("tasks-page").relative().size_full().gap(0)
      .child(h_flex().h(30).flex_none().gap(4).items_center()
        .child(this.propertyButton(t, "todo-back", [svg(`${ICON}/chevron-left.svg`).size(14).text_color(t.muted), "Tasks"])
          .text_color(t.muted).tooltip("Back to the list (Esc)")
          // On press, not click: a focused editor can keep the release for its own selection.
          .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.closeDetail(cx); cx.notify(); }))
        .child(div().flex_1())
        .child(this.pageMenu(t, item)))
      .child(v_flex().flex_1().min_h(0).w_full().max_w(760).mx_auto().px(28).pt(18).gap(0)
        .child(h_flex().flex_none().mb(10)
          .child(Input.new(this.titleField).flex_1().min_w(0).text_size(28).font_bold().text_color(t.foreground)))
        .child(this.property(t, "calendar", "Date", dateValue))
        .child(this.property(t, "circle-check", "Status", status))
        .child(this.property(t, "clock", "Created", div().px(6).text_size(13).text_color(t.foreground)
          .child(momentLabel(item.created_at, this.today))))
        .when(Boolean(item.done && item.done_at), el => el.child(this.property(t, "check-square", "Completed",
          div().px(6).text_size(13).text_color(t.foreground).child(momentLabel(item.done_at, this.today)))))
        .child(div().h(1).flex_none().my(14).bg(t.border))
        .child(v_flex().flex_1().min_h(160).relative()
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
      .key_context("DashboardTasks").track_focus(this.focus)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_key_up((e) => { if (this.typing === "notes") this.editor.keyUp(e); })
      .on_window_mouse_move((e, cx) => this.onDragMove(e, cx))
      .on_window_mouse_up("left", (e, cx) => this.onDragEnd(e, cx))
      .child(item ? this.page(t, item) : this.list(t));
  }
}

export const tasks = {
  id: "tasks",
  title: "Tasks",
  icon: `${ICON}/check-square.svg`,
  view: TasksView,
};
