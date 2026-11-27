import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, theme, exec, appHome, checking, watchFolder, knownAgents, agents, run, openOverlay, notify } from "herdr";
import { PanelFocus } from "./panel-focus.js";
import { takeDue, suggest, loadFormat, dueWords, doneWords, overdue } from "./dates.js";
import { rowKey, rowsFor, reconcile, move, range } from "./model.js";
import { actionFor, tableFor, keyName, keyEvent } from "./keys.js";

const basename = path => path?.split("/").filter(Boolean).pop() ?? "Project";
const shellQuote = value => `'${value.replace(/'/g, "'\\''")}'`;

export default class Todo extends View {
  init(_props, cx) {
    this.snapshot = null;
    this.context = null;
    this.location = null;
    this.mode = localStorage.getItem("mode") === "all" ? "all" : "here";
    this.doneOpen = false;
    this.doneShown = 5;
    this.selected = new Set();
    this.cursor = null;
    this.anchor = null;
    this.editing = null;
    this.menu = null;
    this.inputFocus = false;
    this.loading = false;
    this.busy = false;
    this.error = null;
    this.serial = 0;
    this.sugAt = 0;
    this.scroll = ScrollHandle.new();
    this.menuScroll = ScrollHandle.new();
    this.input = InputState.new({ placeholder: "Add a task (#project @when)" });
    this.editInput = InputState.new();
    this.panelFocus = new PanelFocus(cx, (command, cx) => {
      if (command.startsWith("key:")) this.key(keyEvent(command.slice(4)), cx);
      else if (command === "focus:panel") { this.panelFocus.request(cx); this.focusList(); }
    });
    for (const state of [this.input, this.editInput]) {
      state.on("focus", (_e, cx) => { this.inputFocus = true; this.panelFocus.childFocused = true; cx.notify(); });
      state.on("blur", (_e, cx) => { this.inputFocus = false; this.panelFocus.childFocused = false; cx.notify(); });
      state.on("change", (_e, cx) => { this.sugAt = 0; cx.notify(); });
      state.on("submit", (_e, cx) => this.submit(cx));
    }
    if (checking()) return;
    this.refresh(cx);
    cx.spawn(async cx => {
      await loadFormat();
      cx.notify();
    });
    cx.timer.every(10000, cx => this.refresh(cx));
  }

  currentLocation() {
    const space = spaces().find(s => s.active), f = focused();
    const inSpace = p => space?.tabs.some(tab => tab.id === p.tab);
    const pane = panes().find(p => p.pane === f?.pane && inSpace(p));
    const last = this.location?.space === space?.id ? this.location : null;
    const cwd = pane?.cwd || last?.cwd || space?.folder || panes().find(p => inSpace(p) && p.cwd)?.cwd;
    return { space: space?.id ?? null, cwd: cwd ?? null, remote: Boolean(space?.machine) };
  }

  async helper(folder, command, value) {
    const args = [`${appHome()}/mods/todo/todo.py`, "-p", folder, "--json", command];
    if (value !== undefined) args.push(JSON.stringify(value));
    const result = await exec("python3", args, { timeout: 15000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read project tasks");
    return JSON.parse(result.stdout);
  }

  refresh(cx) {
    if (checking()) return;
    const loc = this.currentLocation(), context = JSON.stringify(loc);
    if (context !== this.context) {
      this.context = context;
      this.location = loc;
      this.snapshot = null;
      this.selected.clear();
      this.cursor = null;
      this.menu = null;
      this.editing = null;
      this.input.set_value("");
      this.error = null;
      this.serial++;
      this.loading = false;
      if (this.inputFocus) this.focusList();
    }
    if (this.loading || this.busy || loc.remote || !loc.cwd) return;
    this.loading = true;
    const serial = ++this.serial;
    cx.spawn(async cx => {
      try {
        const snapshot = await this.helper(loc.cwd, "snapshot");
        if (serial !== this.serial) return;
        this.acceptSnapshot(snapshot);
        this.watch(snapshot.directory, cx);
      } catch (error) {
        if (serial === this.serial) this.error = String(error.message ?? error);
      } finally {
        if (serial === this.serial) this.loading = false;
        cx.notify();
      }
    });
  }

  watch(directory, cx) {
    if (this.watching === directory) return;
    this.watching = directory;
    cx.spawn(async cx => {
      while (this.watching === directory) {
        try {
          this.watcher = watchFolder(directory);
          await this.watcher;
          await cx.sleep(100);
          this.refresh(cx);
        } catch {
          await cx.sleep(5000);
          this.refresh(cx);
        }
      }
    });
  }

  close() { this.watching = null; this.watcher?.cancel(); }

  acceptSnapshot(snapshot) {
    this.snapshot = snapshot;
    if (this.menu && this.menu.targets.some(target => !snapshot.projects.some(p => p.folder === target.folder &&
      p.items.some(item => item.id === target.id && item.text === target.text && !item.done)))) {
      this.menu = null;
      this.error = "Tasks changed externally; reopen agent actions.";
    }
    Object.assign(this, reconcile(this.rows(), this.cursor, this.selected));
    this.reveal();
  }

  rows() { return rowsFor(this.snapshot, this.mode, this.doneOpen, this.doneShown); }
  row() { return this.rows().find(row => rowKey(row) === this.cursor); }
  targets() {
    return this.selected.size ? this.rows().filter(row => row.kind === "task" && this.selected.has(rowKey(row))) : this.row()?.kind === "task" ? [this.row()] : [];
  }
  project(folder = this.snapshot?.folder) { return this.snapshot?.projects.find(p => p.folder === folder); }
  reveal() { const index = this.rows().findIndex(row => rowKey(row) === this.cursor); if (index >= 0) this.scroll.scroll_to_item(index); }
  focusList() { this.inputFocus = false; this.panelFocus.childFocused = false; this.panelFocus.handle.focus(); this.reveal(); }

  mutate(folder, ops, cx, success, expected) {
    if (this.busy || !folder || this.location?.remote) return;
    const project = this.project(folder);
    if (!project) return;
    this.busy = true;
    this.error = null;
    this.serial++;
    this.loading = false;
    const context = this.context;
    const request = { expected: expected ?? project.revision, fileRevision: this.snapshot.fileRevision, ops };
    cx.spawn(async cx => {
      try {
        const snapshot = await this.helper(folder, "apply", request);
        if (context === this.context) {
          // Applying a row in All returns that row's project; retain the current project view.
          if (folder === this.snapshot?.folder) this.acceptSnapshot(snapshot);
          else {
            this.snapshot.projects = snapshot.projects;
            Object.assign(this, reconcile(this.rows(), this.cursor, this.selected));
          }
          success?.(cx);
        }
      } catch (error) {
        if (context === this.context) this.error = String(error.message ?? error);
      } finally {
        this.busy = false;
        this.refresh(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  switchMode(mode, cx) {
    this.mode = mode;
    localStorage.setItem("mode", mode);
    this.selected.clear(); this.menu = null; this.anchor = null;
    Object.assign(this, reconcile(this.rows(), this.cursor, this.selected));
    this.focusList(); cx.notify();
  }

  choose(row, event, cx) {
    const previous = this.cursor;
    this.cursor = rowKey(row);
    this.armed = null;
    if (row.kind === "task" && this.mode === "here" && event.modifiers?.shift) {
      this.anchor ??= previous ?? this.cursor;
      this.selected = new Set(range(this.rows(), this.anchor, this.cursor));
    } else if (row.kind === "task" && this.mode === "here" && (event.modifiers?.platform || event.modifiers?.control)) {
      this.select();
    } else {
      this.anchor = this.cursor;
      if (event.click_count === 2 && row.kind === "task") this.edit(cx);
    }
    if (!this.editing) this.focusList();
    cx.notify();
  }

  select() {
    const row = this.row();
    if (row?.kind !== "task" || this.mode !== "here") return;
    if (this.selected.has(this.cursor)) this.selected.delete(this.cursor); else this.selected.add(this.cursor);
    this.anchor = this.cursor;
  }

  activate(cx) {
    const row = this.row();
    if (!row) return;
    if (row.kind === "task") this.toggle(cx, [row]);
    else if (row.kind === "suggestion") this.mutate(row.folder, [{ op: "import", text: row.text }], cx);
    else if (row.kind === "done") { this.doneOpen = !this.doneOpen; this.reveal(); }
    else if (row.kind === "more") this.doneShown += 10;
  }

  toggle(cx, targets = this.targets()) {
    if (!targets.length) return;
    const done = !targets.every(row => row.done);
    this.mutate(targets[0].folder, targets.map(row => ({ op: done ? "done" : "undo", id: row.id })), cx,
      () => { this.selected.clear(); this.focusList(); });
  }

  edit(cx) {
    const row = this.row();
    if (row?.kind !== "task" || this.busy) return;
    this.editing = { ...row, revision: this.project(row.folder).revision };
    this.menu = null;
    this.editInput.set_value(row.text + (row.due ? ` @${row.due}` : ""));
    this.editInput.focus(); cx.notify();
  }

  projectChoices() {
    return (this.snapshot?.projects ?? []).map(p => ({ key: basename(p.folder), name: p.name }));
  }

  suggestions() { return suggest((this.editing ? this.editInput : this.input).value(), this.editing ? [] : this.projectChoices()); }
  acceptSuggestion(cx) {
    const suggestion = this.suggestions()[this.sugAt];
    if (!suggestion) return;
    const input = this.editing ? this.editInput : this.input;
    input.set_value(input.value().replace(/\S*$/, "") + suggestion.insert + " ");
    this.sugAt = 0; input.focus(); cx.notify();
  }

  submit(cx) {
    if (!this.inputFocus || this.busy || !this.snapshot || this.location?.remote) return;
    const editing = this.editing;
    let value = (editing ? this.editInput : this.input).value().trim(), folder = editing?.folder ?? this.snapshot.folder;
    if (!value) return;
    if (!editing) {
      const tag = /(?:^|\s)#([\w.-]+)/.exec(value);
      if (tag) {
        const matches = this.snapshot.projects.filter(p => basename(p.folder).toLowerCase() === tag[1].toLowerCase());
        if (matches.length !== 1) { this.error = "Project tag is missing or ambiguous; open that project's space instead."; cx.notify(); return; }
        folder = matches[0].folder;
        value = (value.slice(0, tag.index) + " " + value.slice(tag.index + tag[0].length)).trim();
      }
    }
    const { text, due } = takeDue(value);
    this.mutate(folder, [{ op: editing ? "edit" : "add", ...(editing ? { id: editing.id } : {}), text, due }], cx,
      () => { this.editing = null; this.input.set_value(""); this.focusList(); }, editing?.revision);
  }

  delete(cx) {
    const rows = this.targets();
    const row = this.row();
    const targets = rows.length ? rows : row?.kind === "suggestion" ? [row] : [];
    if (!targets.length) return;
    const token = targets.map(rowKey).join("|");
    if (this.armed !== token || Date.now() > this.armedUntil) {
      this.armed = token; this.armedUntil = Date.now() + 3000;
      cx.timer.after(3000, cx => { if (Date.now() >= this.armedUntil) { this.armed = null; cx.notify(); } });
    } else {
      this.armed = null;
      this.mutate(targets[0].folder, targets.map(row => row.kind === "suggestion" ? { op: "drop-suggestion", text: row.text } : { op: "delete", id: row.id }), cx,
        () => { this.selected.clear(); this.focusList(); });
    }
  }

  openAgents(cx) {
    const targets = this.targets().filter(row => !row.done);
    if (!targets.length || this.busy) return;
    this.menu = { targets, options: [], at: 0, loading: true };
    this.focusList();
    const menu = this.menu;
    cx.spawn(async cx => {
      try {
        const installed = (await knownAgents()).filter(agent => agent.installed);
        const ps = panes();
        const roots = await Promise.all(agents().filter(a => !a.address.includes("/")).map(async a => {
          const pane = ps.find(p => p.terminal === a.address);
          if (!pane?.cwd) return null;
          const result = await exec("python3", [`${appHome()}/mods/todo/todo.py`, "-p", pane.cwd, "--json", "snapshot"]);
          if (result.code !== 0 || JSON.parse(result.stdout).folder !== targets[0].folder) return null;
          const tab = spaces().flatMap(s => s.tabs).find(t => t.id === pane.tab);
          return { type: "running", agent: a, label: tab?.named ? tab.name : `${a.program?.name ?? "Agent"}${a.tab_name ? ` · ${a.tab_name}` : ""}`, status: a.status };
        }));
        if (this.menu !== menu) return;
        menu.options = [...roots.filter(Boolean), ...installed.map(agent => ({ type: "new", agent, label: `New ${agent.name} conversation` }))];
      } catch (error) { if (this.menu === menu) this.error = String(error.message ?? error); }
      finally { menu.loading = false; cx.notify(); }
    });
  }

  dispatch(cx) {
    const menu = this.menu, option = menu?.options[menu.at];
    if (!option || this.busy) return;
    const targets = menu.targets;
    const folder = targets[0].folder;
    const task = `Please complete these tasks in ${folder}:\n${targets.map(row => `- ${row.text}${row.due ? ` (due ${row.due})` : ""}`).join("\n")}\n\nAfter implementing and checking each task, mark it done using ${targets.map(row => `todo -p ${shellQuote(folder)} done ${shellQuote(row.id)}`).join("; ")}. Leave incomplete tasks open. Reuse these items rather than logging duplicate requests.`;
    this.busy = true;
    cx.spawn(async cx => {
      try {
        if (option.type === "running") {
          const result = await exec("hc", ["send", option.agent.address, task]);
          if (result.code !== 0) throw new Error(result.stderr || "Could not send tasks to the agent");
          run("pane.focus", { terminal: option.agent.address });
        } else {
          const space = spaces().find(s => !s.machine && s.folder?.replace(/\/$/, "") === folder);
          const name = targets.length > 1 ? `${targets.length} tasks` : targets[0].text.slice(0, 28);
          if (space) { await run("tab.new", { space: space.id, folder, name, argv: option.agent.run, task }); if (!space.active) run("space.select", { id: space.id }); }
          else await run("space.new", { folder, name: basename(folder), tab: name, argv: option.agent.run, task });
        }
        this.menu = null; this.selected.clear();
        notify({ title: "Tasks sent", body: option.label, level: "info" });
      } catch (error) { this.error = String(error.message ?? error); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  state() { return { input: this.inputFocus, menu: Boolean(this.menu) }; }
  showKeys() {
    const keys = tableFor(this.state());
    openOverlay({ mod: "sidebar-keys", kind: "dialog", width: 480, height: 76 + keys.length * 36,
      props: { title: "To do: keys", keys } });
  }

  key(event, cx) {
    const key = keyName(event), action = key && actionFor(this.state(), key);
    if (!action) return false;
    if (this.busy && action !== "help") { cx.stop_propagation?.(); return true; }
    if (this.inputFocus) {
      if (action === "escape") { this.editing = null; this.input.set_value(""); this.focusList(); }
      else if (action === "submit") this.submit(cx);
      else if (action === "suggest" && this.suggestions().length) this.sugAt = Math.max(0, Math.min(this.suggestions().length - 1, this.sugAt + (key === "down" ? 1 : -1)));
      else if (action === "accept" && this.suggestions().length) this.acceptSuggestion(cx);
      else return false;
    } else if (action === "help") this.showKeys();
    else if (action === "escape") {
      if (this.menu) this.menu = null;
      else if (this.armed) this.armed = null;
      else if (this.clearArmed) this.clearArmed = false;
      else if (this.selected.size) this.selected.clear();
      else this.panelFocus.dismiss();
      if (this.menu === null) this.reveal();
    } else if (this.menu) {
      if (action === "down" || action === "up") {
        this.menu.at = Math.max(0, Math.min(this.menu.options.length - 1, this.menu.at + (action === "down" ? 1 : -1)));
        this.menuScroll.scroll_to_item(this.menu.at);
      } else if (action === "dispatch") this.dispatch(cx);
    } else if (action === "down" || action === "up" || action === "range") {
      const old = this.cursor;
      this.cursor = move(this.rows(), this.cursor, action === "down" || key === "J" ? 1 : -1);
      this.armed = null;
      if (action === "range" && this.mode === "here") {
        this.anchor ??= old;
        this.selected = new Set(range(this.rows(), this.anchor, this.cursor));
      } else this.anchor = this.cursor;
      this.reveal();
    } else if (action === "activate") this.activate(cx);
    else if (action === "add" && this.snapshot && !this.location?.remote) this.input.focus();
    else if (action === "edit") this.edit(cx);
    else if (action === "select") this.select();
    else if (action === "toggle") this.toggle(cx);
    else if (action === "delete") this.delete(cx);
    else if (action === "send") this.openAgents(cx);
    cx.stop_propagation?.(); cx.notify(); return true;
  }

  render(cx) {
    if (!checking() && JSON.stringify(this.currentLocation()) !== this.context) this.refresh(cx);
    const t = theme(), project = this.project();
    const remote = this.location?.remote;
    const rows = remote ? [] : this.rows();
    const open = (this.mode === "all" ? this.snapshot?.projects.flatMap(p => p.items) : project?.items)?.filter(item => !item.done).length ?? 0;
    const button = (id, label, fn, on = false) => div().id(id).px(7).py(3).rounded(5).cursor_pointer().text_size(11.5)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { if (!this.busy) fn(cx); }).child(label);
    const header = h_flex().h(42).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().font_semibold().child("To do"))
      .child(div().px(6).py(2).rounded(8).border_1().border_color(t.border).text_size(10.5).text_color(t.muted).child(`${open} open`))
      .when(Boolean(project) && !remote, el => el
        .child(button("todo-log", "Log", cx => this.mutate(project.folder, [{ op: "option", key: "log", value: !project.opts.log }], cx), project.opts.log).tooltip("Agents track requests in this project"))
        .child(button("todo-sync", "Sync", cx => this.mutate(project.folder, [{ op: "option", key: "sync", value: !project.opts.sync }], cx), project.opts.sync).tooltip("Write task changes to this project's TODO.md")));
    const renderRow = row => {
      const key = rowKey(row), current = key === this.cursor, selected = this.selected.has(key);
      if (row.kind === "label") return div().h(30).px(8).pt(8).text_size(11).font_semibold().text_color(t.muted).child(row.text);
      if (row.kind === "done" || row.kind === "more") return h_flex().id(`todo-${key}`).min_h(30).px(8).gap(6).items_center().rounded(6)
        .bg(current ? t.selected : t.background).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((event, cx) => { this.choose(row, event, cx); this.activate(cx); cx.notify(); })
        .child(div().flex_1().text_size(12).text_color(t.muted).child(row.kind === "done" ? `${this.doneOpen ? "▾" : "▸"} Done · ${row.count}` : row.text))
        .when(row.kind === "done", el => el.child(button("todo-clear", this.clearArmed ? "Clear done?" : "Clear", cx => {
          if (!this.clearArmed) { this.clearArmed = true; cx.timer.after(3000, cx => { this.clearArmed = false; cx.notify(); }); cx.notify(); }
          else {
            this.clearArmed = false;
            const projects = this.snapshot.projects.filter(p => (this.mode === "all" || p.folder === this.snapshot.folder) && p.items.some(i => i.done));
            // Clear one project at a time, retaining the rest on failures.
            this.clearProjects(projects, cx);
          }
        })));
      const hot = current || this.hover === key;
      const box = row.kind === "task" ? div().id(`todo-check-${row.id}`).size(14).flex_none().rounded(3).border_1().border_color(row.done ? t.ansi2 : t.muted)
        .when(row.done, el => el.bg(t.ansi2).child(svg("mods/todo/checkbox.svg").size(12).text_color(t.background)))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_event, cx) => { this.cursor = key; this.focusList(); this.toggle(cx, [row]); }) : div().w(14).flex_none().text_color(t.accent).child("+");
      const meta = row.done ? row.doneOn && doneWords(row.doneOn) : row.due && dueWords(row.due);
      return h_flex().id(`todo-${key}`).min_h(32).px(8).py(4).gap(8).items_center().rounded(6).cursor_pointer()
        .bg(current || selected ? t.selected : t.background).hover(s => s.bg(t.hover))
        .on_hover((on, cx) => { this.hover = on ? key : null; cx.notify(); })
        .on_click((event, cx) => this.choose(row, event, cx))
        .child(box)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().text_size(13).text_color(row.done ? t.dim : t.foreground).when(row.done, el => el.line_through())
            .when(!hot, el => el.truncate()).when(hot, el => el.whitespace_normal()).child(`${selected ? "• " : ""}${row.text}`))
          .when(this.mode === "all", el => el.child(div().text_size(10.5).text_color(t.dim).child(row.project))))
        .when(Boolean(meta) && !hot, el => el.child(div().flex_none().text_size(11).text_color(!row.done && row.due && overdue(row.due) ? t.ansi1 : t.dim).child(meta)))
        .when(hot, el => el.child(h_flex().gap(1).flex_none()
          .when(row.kind === "suggestion", el => el.child(button(`import-${key}`, "+", cx => this.mutate(row.folder, [{ op: "import", text: row.text }], cx))))
          .when(row.kind === "task" && !row.done, el => el.child(button(`agent-${key}`, "Agent", cx => { this.cursor = key; this.openAgents(cx); })))
          .child(button(`delete-${key}`, this.armed === (this.selected.size ? this.targets().map(rowKey).join("|") : key) ? "Sure?" : "×", cx => { this.cursor = key; this.delete(cx); }))));
    };
    const input = this.editing ? this.editInput : this.input;
    const suggestions = this.inputFocus ? this.suggestions() : [];
    const editor = v_flex().flex_none().mx(8).mb(6).gap(2)
      .child(h_flex().h(32).px(8).gap(5).rounded(6).border_1().border_color(this.inputFocus ? t.accent : t.border).bg(t.raised)
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.panelFocus.request(cx); })
        .child(Input.new(input).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground)))
      .children(suggestions.map((suggestion, i) => h_flex().id(`todo-suggest-${i}`).min_h(25).px(8).gap(6).items_center().rounded(4)
        .bg(i === this.sugAt ? t.selected : t.background).cursor_pointer().text_size(11.5)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.sugAt = i; this.acceptSuggestion(cx); })
        .child(div().flex_1().child(suggestion.label)).child(div().text_color(t.dim).child(suggestion.hint ?? ""))));
    const state = this.state();
    const hintActions = state.input ? ["submit", "escape"] : state.menu ? ["down", "dispatch"] : ["down", "activate", "add"];
    const hints = tableFor(state).filter(entry => hintActions.includes(entry.action));
    this.panelFocus.childFocused = this.inputFocus;
    return this.panelFocus.frame(v_flex().size_full().min_w(0).min_h(0).bg(t.background).text_color(t.foreground).text_size(13), t)
      .on_key_down((event, cx) => this.key(event, cx))
      .child(header)
      .when(!remote && Boolean(this.snapshot), el => el
        .child(h_flex().h(34).px(8).gap(4).items_center().flex_none()
          .child(button("todo-here", project?.name ?? "Project", cx => this.switchMode("here", cx), this.mode === "here"))
          .child(button("todo-all", "All", cx => this.switchMode("all", cx), this.mode === "all")))
        .child(editor))
      .when(Boolean(this.error), el => el.child(div().px(12).py(6).text_size(11.5).text_color(t.ansi1).whitespace_normal().child(this.error)))
      .when(Boolean(this.armed), el => el.child(div().px(12).py(4).text_size(11.5).text_color(t.ansi1).child("Press d / click Sure? again to delete · Esc cancels")))
      .when(this.selected.size > 0, el => el.child(h_flex().px(8).pb(5).gap(3).items_center().flex_wrap().flex_none()
        .child(div().flex_1().text_size(11.5).text_color(t.muted).child(`${this.selected.size} selected`))
        .child(button("todo-bulk-done", "Done", cx => this.toggle(cx)))
        .child(button("todo-bulk-send", "Agent", cx => this.openAgents(cx)))
        .child(button("todo-bulk-delete", "Delete", cx => this.delete(cx)))
        .child(button("todo-bulk-cancel", "Cancel", cx => { this.selected.clear(); this.focusList(); cx.notify(); }))))
      .child(this.menu ? this.renderAgents(t, button) : v_flex().id("todo-scroll").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).px(6).pb(8)
        .children(rows.map(renderRow))
        .when(rows.length === 0, el => el.child(div().px(6).py(14).text_size(12).text_color(t.muted).whitespace_normal()
          .child(remote ? "To do is available for local projects. Remote projects are not supported yet." : this.loading && !this.snapshot ? "Loading tasks…" : !this.location?.cwd ? "Open a local project to keep its tasks here." : "No tasks yet. Press a to add one."))))
      .child(h_flex().h(28).flex_none().px(10).gap(8).items_center().border_t(1).border_color(t.border)
        .child(h_flex().flex_1().min_w(0).gap(10).overflow_hidden().children(hints.map(entry => div().flex_none().text_size(10.5).text_color(t.dim).child(`${entry.caps[0]} ${entry.label}`))))
        .child(button("todo-keys", "?", () => this.showKeys())));
  }

  clearProjects(projects, cx) {
    if (this.busy || !projects.length) return;
    const context = this.context;
    this.busy = true;
    this.error = null;
    this.serial++;
    this.loading = false;
    cx.spawn(async cx => {
      try {
        for (const project of projects) {
          const snapshot = await this.helper(project.folder, "apply", { expected: project.revision, ops: [{ op: "clear" }] });
          if (context !== this.context) break;
          this.snapshot.projects = snapshot.projects;
        }
        Object.assign(this, reconcile(this.rows(), this.cursor, this.selected));
      } catch (error) { this.error = String(error.message ?? error); }
      finally { this.busy = false; this.refresh(cx); cx.notify(); }
    });
  }

  renderAgents(t, button) {
    const menu = this.menu;
    return v_flex().flex_1().min_h(0).px(8).gap(4)
      .child(h_flex().h(30).flex_none().items_center().gap(6)
        .child(div().flex_1().text_size(12).font_semibold().child(`Send ${menu.targets.length} task${menu.targets.length === 1 ? "" : "s"}`))
        .child(button("todo-agent-back", "Back", cx => { this.menu = null; this.focusList(); cx.notify(); })))
      .child(v_flex().id("todo-agents").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.menuScroll)
        .children(menu.options.map((option, i) => h_flex().id(`todo-agent-${i}`).min_h(32).px(8).gap(8).items_center().rounded(6).cursor_pointer()
          .bg(menu.at === i ? t.selected : t.background).hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { menu.at = i; this.dispatch(cx); })
          .child(div().size(6).rounded(3).flex_none().bg(option.status ? t[option.status] ?? t.idle : t.accent))
          .child(div().flex_1().text_size(12).child(option.label))))
        .when(!menu.options.length, el => el.child(div().px(8).py(12).text_size(12).text_color(t.muted).child(menu.loading ? "Finding agents…" : "No installed agents found."))));
  }
}
