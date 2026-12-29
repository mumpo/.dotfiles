import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, Popover } from "gpui-base";
import { spaces, panes, run, openOverlay, theme, window, shared, layout, settings, nextCommand } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The right sidebar (the "panel" column, its views in the "panel-body" stack).
// Its header (mods/right-sidebar) hides it; while hidden, this bar shows the toggle.
const VIEWS = ["files", "changes"];
const toggleSidebar = () => run("layout.toggle", { id: "panel" });
const showView = (id) => { run("layout.select", { stack: "panel-body", child: id }); run("layout.show", { id: "panel" }); };

// A tab's label: its own name when someone gave one, else what runs in it:
// the agent session's own title, else the program (zsh for a plain shell).
function tabName(c, ps) {
  if (c.named) return c.name;
  const mine = ps.filter((p) => p.tab === c.id);
  const p = mine.find((p) => p.program?.agent) ?? mine.find((p) => p.focused) ?? mine[0];
  // An agent sets its terminal title to what the session is about; drop the status glyph before it.
  const title = p?.program?.agent ? p.title?.replace(/^[^\p{L}\p{N}]+/u, "").trim() : "";
  return title || p?.program?.name || "Terminal";
}

// A chat tab has no terminal: show the icon of the agent it talks to.
const chatProgram = (tab, ps) => {
  const agent = ps.some(p => p.tab === tab && p.mod === "chat") && shared("chat.tabagent")?.[tab];
  return agent ? { icon: agent === "claude" ? "mods/chat/claude-star.svg" : (theme().is_dark ? "mods/chat/openai.svg" : "mods/chat/openai-dark.svg"), tint: false } : null;
};

// A review tab shows the review icon.
const reviewProgram = (tab, ps) => ps.some(p => p.tab === tab && p.mod === "review") ? { icon: "mods/tabs-nums/review.svg", tint: true } : null;

// A markdown tab shows the markdown icon.
const markdownProgram = (tab, ps) => ps.some(p => p.tab === tab && p.mod === "markdown") ? { icon: "mods/tabs-nums/markdown.svg", tint: true } : null;

// The "+" menu: what a new tab holds.
const NEW_TABS = [
  ["terminal", "Terminal", "mods/tabs-nums/terminal.svg", () => run("tab.new")],
  ["chat", "Chat", "mods/tabs-nums/robot.svg", () => run("mod.open", { name: "chat" })],
  ["review", "Review", "mods/tabs-nums/review.svg", () => run("mod.open", { name: "review" })],
  ["markdown", "Markdown", "mods/tabs-nums/markdown.svg", () => run("mod.open", { name: "markdown" })],
];

// A chat tab has no terminal, so the host never gives it a status: the chat publishes its own.
const tabStatus = (c) => shared("chat.status")?.[c.id] ?? c.status;

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.newOpen = false;
    this.scroll = ScrollHandle.new();
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle-sidebar") toggleSidebar();
        else {
          const id = command.replace(/^toggle-/, "");
          if (VIEWS.includes(id) && command === `toggle-${id}`) this.togglePanel(id);
        }
      }
    });
  }

  togglePanel(id) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    if (!panel || !body?.children?.some(child => child.id === id)) return;
    if (!panel.hidden && body.active === id) run("layout.hide", { id: "panel" });
    else showView(id);
  }

  newMenu(t, button) {
    const item = ([id, label, icon, action]) => h_flex().id(`tab-new-${id}`).h(32).px(10).gap(10).items_center().rounded(6).cursor_pointer()
      .text_size(12.8).text_color(t.foreground).hover(s => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); this.newOpen = false; cx.notify(); action(); })
      .child(svg(icon).size(15).flex_none().text_color(t.muted))
      .child(label);
    return Popover.new("tab-new-menu").open(this.newOpen).anchor("bottom_right")
      .on_open_change((open, cx) => { this.newOpen = open; cx.notify(); })
      .trigger(button("tab-new", "+", () => {}))
      .content(v_flex().w(180).p(4).gap(2).rounded(10).border_1().border_color(t.border).bg(t.popover)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .children(NEW_TABS.map(item)));
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const program = chatProgram(c.id, panes()) ?? reviewProgram(c.id, panes()) ?? markdownProgram(c.id, panes()) ?? panes().find(p => p.tab === c.id && p.program?.agent)?.program ?? panes().find(p => p.tab === c.id)?.program;
      const name = tabName(c, panes());
      const tab = h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(6).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .bg(c.active ? t.selected : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .when(!c.active, el => el.hover(s => s.bg(t.hover)))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .child(div().flex_none().text_color(t.dim).child(String(i + 1)))
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().when(c.active, el => el.font_semibold()).child(c.zoomed ? `${name} Z` : name))
        .when(tabStatus(c) === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(tabStatus(c) === "blocked" || tabStatus(c) === "done", el => el.child(div().size(6).rounded(3).bg(t[tabStatus(c)])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().relative().h_full().flex_none().items_center().child(tab);
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0) - (find(root, "activity-bar")?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel");
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_l(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => { if (Math.abs(e.delta.y) >= 1) run(e.delta.y > 0 ? "tab.prev" : "tab.next"); })
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(this.newMenu(t, button))
      // The right sidebar's own header has this toggle while it shows.
      .when(Boolean(panel?.hidden), el => el.child(button("rsb-show", svg("mods/right-sidebar/sidebar-right.svg").size(15), toggleSidebar).size(28).text_color(t.muted).tooltip("Show sidebar")))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs-nums/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs-nums/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs-nums/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
