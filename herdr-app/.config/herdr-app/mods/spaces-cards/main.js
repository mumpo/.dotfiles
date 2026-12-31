// Spaces as cards, in the app's space order (ctrl-1..9 follow it). Each card:
// the repo's GitHub owner avatar (a dotted box outside a repo) and the repo or
// folder name, commits to pull/push, agents per kind and other tabs; the agent tab's title;
// the branch, with a worktree mark for linked checkouts. Click to switch,
// right-click for the space menu. Quick jump (cmd-w) badges come from shared "quickjump".
// Spaces can sit in one level of named groups (groups.js, shared "space.groups"): a
// header with a caret, the title, PRs and spaces in it, its cards indented behind a
// bar. Click a header to fold it, right-click for its menu; drag spaces in and out
// of groups and groups around (a folded group opens after a second's hover). While
// quick jump is open every group shows open, so every space has its badge.
// Agents change groups with the space-group CLI (~/.local/bin): it drops a request
// in REQUESTS/inbox, this applies it and answers in REQUESTS/outbox under the same name.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, run, openOverlay, exec, theme, shared, setShared, watchFolder, window, layout, checking, machines, appHome, readTextFile, writeTextFile } from "herdr";
import * as G from "./groups.js";

const ICON = "mods/spaces-cards";
const AVATARS = `${ICON}/.avatars`;
const REQUESTS = "data/space-groups";
// Changes made outside Herdr (a commit in another app): looked for this often.
const FALLBACK = 60000;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;
const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "~";

// Where a space is now: the live folder of its active tab (a chat publishes its own,
// a review its repo), else of its other tabs in order, else where it was made.
function place(s, ps) {
  const chats = shared("chat.cwd") ?? {}, reviews = shared("review.root") ?? {}, docs = shared("markdown.root") ?? {};
  const tabs = [...(s.tabs ?? [])].sort((a, b) => Number(b.active) - Number(a.active));
  for (const c of tabs) {
    const mine = ps.filter((p) => p.tab === c.id).sort((a, b) => Number(b.focused) - Number(a.focused));
    for (const p of mine) {
      const at = p.cwd || (p.mod === "chat" ? chats[p.tab] : p.mod === "review" ? reviews[p.tab] : p.mod === "markdown" ? docs[p.tab] : null);
      if (at) return at;
    }
  }
  return s.folder;
}
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);

// The agent a tab runs, as its icon: a chat pane's (it publishes which agent it talks to), else a terminal agent's. Null: no agent.
function agentIcon(c, ps) {
  const chat = ps.some((p) => p.tab === c.id && p.mod === "chat") && shared("chat.tabagent")?.[c.id];
  if (chat) return { icon: chat === "claude" ? `${ICON}/claude-star.svg` : (theme().is_dark ? "mods/chat/openai.svg" : "mods/chat/openai-dark.svg"), tint: false };
  const program = ps.find((p) => p.tab === c.id && p.program?.agent)?.program;
  return program ? { icon: program.icon, tint: Boolean(program.tint) } : null;
}

// An agent tab's title: its given name (a chat names its tab after the
// conversation), else the session title the agent set on its terminal. Empty until there is one.
function agentTitle(c, ps) {
  if (c.named) return c.name;
  const p = ps.find((p) => p.tab === c.id && p.program?.agent);
  return p?.title?.replace(/^[^\p{L}\p{N}]+/u, "").trim() ?? "";
}

// A chat tab has no terminal, so the host never gives it a status: the chat publishes its own.
const tabStatus = (c) => shared("chat.status")?.[c.id] ?? c.status;
const RANK = { blocked: 4, done: 3, working: 2 };
const spaceStatus = (s) => (s.tabs ?? []).reduce((best, c) => (RANK[tabStatus(c)] ?? 0) > (RANK[best] ?? 0) ? tabStatus(c) : best, s.status);

const groupState = () => G.normalize(shared(G.KEY));
// A groups.js change: the new state, then the space.move commands that keep groups together.
function apply(result) {
  if (!result) return;
  setShared(G.KEY, result.state);
  for (const m of result.moves) run("space.move", m);
}
const sameTarget = (a, b) => a?.kind === b?.kind && a?.id === b?.id && Boolean(a?.after) === Boolean(b?.after);

export default class SpacesCards extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, owner, branch, ahead, behind, linked, repo } | null (not a repo)
    this.checked = {}; // where() -> last look
    this.pending = new Set();
    this.watching = new Set();
    this.avatars = {}; // owner -> "ready" | "missing" | "loading"
    this.press = null; // left press on a card or a group header: { drag: { kind, id }, x, y }
    this.drag = null; // what is being dragged: { kind: "space" | "group", id }
    this.over = null; // where it would land (a groups.js drop target) and whether it can: { kind, id, after, ok }
    this.expand = null; // a folded group hovered while dragging a space: { id, task } opens it after a second
    this.moved = false; // a drag happened since the last press: swallow its click
    this.seen = new Set(); // spaces seen alive this session: one gone now was closed
    this.pruning = false;
    if (checking()) return;
    cx.timer.every(1000, (cx) => this.poll(cx));
    cx.spawn(async (cx) => this.inbox(cx));
  }

  // Serves space-group requests for as long as this copy lives (hidden too).
  async inbox(cx) {
    const root = `${appHome()}/${REQUESTS}`;
    await exec("mkdir", ["-p", `${root}/inbox`, `${root}/outbox`]);
    for (;;) {
      await this.serve(root);
      // Touching cx ends this loop once a reload has replaced the copy.
      cx.notify();
      try { await watchFolder(`${root}/inbox`); }
      catch { await new Promise((done) => cx.timer.after(2000, () => done())); }
    }
  }

  async serve(root) {
    const ls = await exec("ls", ["-1", `${root}/inbox`]);
    for (const name of ls.stdout.split("\n").filter((n) => n.endsWith(".json"))) {
      const path = `${root}/inbox/${name}`;
      const text = await readTextFile(path);
      await exec("rm", ["-f", path]);
      if (text === null) continue;
      let reply;
      try {
        const { result, reply: r } = G.request(spaces(), shared(G.KEY), JSON.parse(text));
        apply(result);
        reply = r;
      } catch (e) {
        reply = { ok: false, error: `Bad request: ${e?.message ?? e}` };
      }
      await writeTextFile(`${root}/outbox/${name}`, JSON.stringify(reply), null).catch(() => {});
    }
  }

  poll(cx) {
    const now = Date.now(), ps = panes();
    const due = new Set();
    for (const s of spaces()) {
      const k = where(s, ps);
      if (!JSON.parse(k)[1]) continue;
      if (!(k in this.git)) due.add(k);
      else if (window()?.active && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
    }
    if (due.size) this.refresh(due, cx);
  }

  refresh(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        await Promise.all(keys.map((k) => this.check(k, cx)));
      }
      this.busy = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    try {
      const [top, common] = await Promise.all([
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      ]);
      if (top.code !== 0 || common.code !== 0) { this.git[key] = null; return; }
      const root = top.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts, remote] = await Promise.all([
        exec("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
        exec("git", ["remote", "get-url", "origin"], { cwd, on }),
      ]);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const gh = remote.code === 0 ? remote.stdout.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/) : null;
      // Open PR for the branch, if gh is installed and one exists. A failed lookup (offline) keeps the last answer.
      let pr = this.git[key]?.pr ?? null;
      if (gh && branch.code === 0) {
        const out = await exec("gh", ["pr", "view", "--json", "number,url,state"], { cwd, on, timeout: 10000 }).catch(() => null);
        if (out?.code === 0) {
          try {
            const info = JSON.parse(out.stdout);
            pr = info.state === "OPEN" && /^https:\/\//.test(info.url) ? { number: info.number, url: info.url } : null;
          } catch { pr = null; }
        } else if (out) pr = null;
      } else pr = null;
      this.git[key] = {
        name: gh?.[2] ?? (repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "")),
        owner: gh?.[1] ?? null,
        branch: branch.code === 0 ? branch.stdout.trim() : "(detached)",
        ahead, behind, pr,
        linked: repo !== `${root}/.git`,
      };
      if (gh) this.avatar(gh[1], cx);
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
    }
  }

  // A local repo's git folder changed (a commit, a checkout, a fetch): look again.
  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        for (;;) {
          await watchFolder(repo);
          const ps = panes();
          const keys = spaces().map((s) => where(s, ps)).filter((k) => this.git[k] && JSON.parse(k)[0] === null);
          this.refresh(new Set(keys), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  // GitHub's avatar for the owner, kept on disk (a hidden folder, so saving it doesn't reload the mod).
  avatar(owner, cx) {
    if (this.avatars[owner]) return;
    this.avatars[owner] = "loading";
    cx.spawn(async (cx) => {
      const home = (await exec("sh", ["-c", 'printf %s "${XDG_CONFIG_HOME:-$HOME/.config}/herdr-app"'])).stdout;
      const file = `${home}/${AVATARS}/${owner}.png`;
      const r = await exec("sh", ["-c", 'test -s "$2" || { mkdir -p "$(dirname "$2")" && curl -fsSL --max-time 10 -o "$2.tmp" "https://github.com/$1.png?size=64" && mv "$2.tmp" "$2"; }', "avatar", owner, file]);
      this.avatars[owner] = r.code === 0 ? "ready" : "missing";
      cx.notify();
    });
  }

  mark(g, t, size = 18) {
    if (g?.owner && this.avatars[g.owner] === "ready") return image(`${AVATARS}/${g.owner}.png`).size(size).rounded(4).flex_none();
    return svg(`${ICON}/folder.svg`).size(size).flex_none().text_color(t.dim);
  }

  status(s, t) {
    const st = spaceStatus(s);
    if (st === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    if (st === "blocked" || st === "done") return div().size(7).flex_none().rounded_full().bg(t[st]);
    return null;
  }

  // Quick jump: a badge while its letters still match what was typed.
  badge(s, t) {
    const jump = shared("quickjump");
    const label = jump?.labels?.[s.id];
    if (!label?.startsWith(jump.typed ?? "")) return null;
    return div().flex_none().h(18).min_w(18).px(4).rounded(4).bg("#facc15").text_color("#1f1f1f")
      .text_size(11).font_semibold().flex().items_center().justify_center().child(label);
  }

  card(s, ps, t) {
    const g = this.git[where(s, ps)] ?? null;
    const tabs = s.tabs ?? [];
    const icons = new Map(tabs.map((c) => [c.id, agentIcon(c, ps)]));
    const agents = tabs.filter((c) => icons.get(c.id));
    // One count per kind of agent, in the order they first appear.
    const kinds = new Map();
    for (const c of agents) {
      const a = icons.get(c.id);
      kinds.set(a.icon, { ...a, n: (kinds.get(a.icon)?.n ?? 0) + 1 });
    }
    const shown = agents.find((c) => c.active) ?? agents[0];
    const title = shown ? agentTitle(shown, ps) : "";
    const count = (n, icon, tint) => h_flex().gap(3).items_center().flex_none()
      .child(div().child(String(n)))
      .child(tint ? svg(icon).size(12) : image(icon).size(12));
    const stop = (_e, cx) => cx.stop_propagation();
    // Drop target: only within the dragged space's machine, as space.move does (groups.js refuses the rest).
    const target = this.over?.ok && this.over.kind === "space" && this.over.id === s.id;
    const after = target && this.over.after;
    const dragged = this.drag?.kind === "space" && this.drag.id === s.id;
    return v_flex().id(`space-${s.id}`).relative().flex_none().px(10).py(8).gap(3).rounded(8).cursor_pointer()
      .when(s.active, (el) => el.bg(t.selected))
      .when(!s.active && !this.drag, (el) => el.hover((st) => st.bg(t.hover)))
      .when(dragged, (el) => el.opacity(0.5))
      .on_mouse_down("left", (e) => { this.moved = false; this.press = { drag: { kind: "space", id: s.id }, x: e.position.x, y: e.position.y }; })
      .on_mouse_move((e, cx) => this.hover({ kind: "space", id: s.id, after: e.local_position.y > e.bounds.height / 2 }, cx))
      .on_click(() => { if (!this.moved) run("space.select", { id: s.id }); })
      .on_mouse_down("right", (_e, cx) => { stop(_e, cx); openOverlay({ mod: "space-menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: s.id } } }); })
      .child(h_flex().gap(8).items_center().text_size(12.5).text_color(t.muted)
        .child(this.badge(s, t) ?? this.mark(g, t))
        .child(div().flex_1().min_w(0).truncate().child(s.named ? s.name : g?.name ?? base(place(s, ps))))
        .child(h_flex().gap(8).items_center().flex_none().text_size(11.5).text_color(t.dim)
          .when(Boolean(g?.behind), (el) => el.child(h_flex().gap(1).items_center().child(svg(`${ICON}/down.svg`).size(11)).child(String(g.behind))))
          .when(Boolean(g?.ahead), (el) => el.child(h_flex().gap(1).items_center().child(svg(`${ICON}/up.svg`).size(11)).child(String(g.ahead))))
          .children([...kinds.values()].map((k) => count(k.n, k.icon, k.tint)))
          .when(tabs.length > agents.length, (el) => el.child(count(tabs.length - agents.length, `${ICON}/terminal.svg`, true)))))
      .child(h_flex().h(20).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().text_color(s.active ? t.foreground : t.muted).child(title))
        .children([this.status(s, t)].filter(Boolean)))
      .when(Boolean(g), (el) => el.child(h_flex().gap(5).items_center().text_size(12).text_color(t.dim)
        .when(g.linked, (el) => el.child(svg(`${ICON}/worktree.svg`).size(12).flex_none()))
        .child(div().min_w(0).flex_1().truncate().child(g.branch))
        .when(Boolean(g.pr), (el) => el.child(h_flex().id(`pr-${s.id}`).items_center().flex_none().text_color(t.dim).cursor_pointer().hover((st) => st.text_color(t.foreground))
          .tooltip(`Open pull request #${g.pr.number}`)
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { stop(_e, cx); cx.open_url(g.pr.url); })
          .child(svg(`${ICON}/pr.svg`).size(12).flex_none())))))
      .when(target, (el) => el.child(this.dropLine(t, after)));
  }

  dropLine(t, after) {
    return div().absolute().left(6).right(6).h(2).rounded(1).bg(t.accent).when(after, (d) => d.bottom(-2)).when(!after, (d) => d.top(-2));
  }

  groupHeader(e, ps, t, open) {
    const target = this.over?.ok && this.over.kind === "header" && this.over.id === e.id;
    // A space dropped on the bottom half goes into the group: a ring, not a line.
    const into = target && this.over.after && this.drag?.kind === "space";
    const prs = e.members.filter((s) => this.git[where(s, ps)]?.pr).length;
    const current = e.members.some((s) => s.active);
    const holdsActive = !open && current;
    // pl(2) + the 1px border puts the 14px caret's middle at 10: over the members' bar.
    return h_flex().id(`group-${e.id}`).relative().flex_none().h(32).pl(2).pr(8).gap(6).items_center().rounded(6).cursor_pointer()
      .border_1().border_color(into ? t.accent : "#00000000")
      .when(holdsActive, (el) => el.bg(t.selected))
      .when(!holdsActive && !this.drag, (el) => el.hover((st) => st.bg(t.hover)))
      .when(this.drag?.kind === "group" && this.drag.id === e.id, (el) => el.opacity(0.5))
      .on_mouse_down("left", (ev) => { this.moved = false; this.press = { drag: { kind: "group", id: e.id }, x: ev.position.x, y: ev.position.y }; })
      .on_mouse_move((ev, cx) => this.hover({ kind: "header", id: e.id, after: ev.local_position.y > ev.bounds.height / 2 }, cx))
      .on_click(() => { if (!this.moved) apply(G.setCollapsed(shared(G.KEY), e.id, !e.collapsed)); })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "space-menu", kind: "popup", width: 200, height: 82, props: { tab: "group", target: { id: e.id } } });
      })
      .child(svg(`${ICON}/${open ? "chevron-down" : "chevron-right"}.svg`).size(14).flex_none().text_color(t.dim))
      // Lit only for the group holding the shown space, as a card's title is for its space.
      .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_semibold().text_color(current ? t.foreground : t.muted).child(e.title))
      .child(h_flex().gap(8).items_center().flex_none().text_size(11.5).text_color(t.dim)
        .when(prs > 0, (el) => el.child(h_flex().gap(2).items_center().child(svg(`${ICON}/pr.svg`).size(12)).child(String(prs))))
        .child(div().child(String(e.members.length))))
      .when(target && !this.over.after, (el) => el.child(this.dropLine(t, false)));
  }

  group(e, ps, t, jumping) {
    const open = !e.collapsed || jumping;
    // A group dropped below another lands after all of it.
    const below = this.over?.ok && this.over.kind === "header" && this.over.id === e.id && this.over.after && this.drag?.kind === "group";
    return v_flex().id(`grp-${e.id}`).relative().flex_none().gap(2)
      .child(this.groupHeader(e, ps, t, open))
      // The bar at 10, where an ungrouped card's content starts (its px(10)).
      .when(open, (el) => el.child(v_flex().ml(10).pl(6).gap(2).border_l(1).border_color(t.border)
        .children(e.members.map((s) => this.card(s, ps, t)))))
      .when(below, (el) => el.child(this.dropLine(t, true)));
  }

  // The pointer is over a drop target while dragging: remember it (and whether it can take
  // the drop), and open a folded group a second after a space starts hovering it.
  hover(target, cx) {
    if (!this.drag) return;
    // A group over another group's card: it can only go after that group.
    if (this.drag.kind === "group" && target.kind === "space") {
      const gid = G.groupOf(groupState(), target.id);
      if (gid) target = { kind: "header", id: gid, after: true };
    }
    if (sameTarget(this.over, target)) return;
    const ok = G.drop(spaces(), shared(G.KEY), this.drag, target) !== null;
    this.over = { ...target, ok };
    const folded = target.kind === "header" && target.after && this.drag.kind === "space" && groupState().groups[target.id]?.collapsed;
    if (this.expand && (!folded || this.expand.id !== target.id)) { this.expand.task.cancel(); this.expand = null; }
    if (folded && ok && !this.expand) {
      const id = target.id;
      this.expand = { id, task: cx.timer.after(1000, (cx) => { this.expand = null; apply(G.setCollapsed(shared(G.KEY), id, false)); cx.notify(); }) };
    }
    cx.notify();
  }

  dragMove(e, cx) {
    if (!this.press || e.pressed_button !== "left") {
      if (this.press || this.drag) this.endDrag(cx);
      return;
    }
    if (!this.drag && Math.hypot(e.position.x - this.press.x, e.position.y - this.press.y) > 5) {
      this.drag = this.press.drag;
      this.moved = true;
      cx.notify();
    }
  }

  dragEnd(cx) {
    const { drag, over } = this;
    if (drag && over?.ok) apply(G.drop(spaces(), shared(G.KEY), drag, over));
    this.endDrag(cx);
  }

  endDrag(cx) {
    const had = this.drag;
    this.expand?.task.cancel();
    this.press = this.drag = this.over = this.expand = null;
    if (had) cx.notify();
  }

  // Closed spaces leave their groups, and a group left empty goes.
  prune(list, cx) {
    for (const s of list) this.seen.add(s.id);
    if (checking() || this.pruning) return;
    const ms = machines();
    const allReady = list.length > 0 && ms.length > 0 && ms.every((m) => m.layout === "ready");
    const next = G.prune(list, shared(G.KEY), this.seen, allReady);
    if (!next) return;
    this.pruning = true;
    cx.spawn(async () => { this.pruning = false; setShared(G.KEY, next); });
  }

  // The rail: one avatar per space.
  cell(s, ps, t) {
    const g = this.git[where(s, ps)] ?? null;
    const st = this.status(s, t);
    return div().id(`space-${s.id}`).relative().size(32).flex_none().flex().items_center().justify_center().rounded(8).cursor_pointer()
      .when(s.active, (el) => el.bg(t.selected))
      .when(!s.active, (el) => el.hover((x) => x.bg(t.hover)))
      .on_click(() => run("space.select", { id: s.id }))
      .child(this.mark(g, t, 18))
      .when(Boolean(st), (el) => el.child(div().absolute().top(2).right(2).child(st)))
      .children([this.badge(s, t)?.absolute().top(0).left(0)].filter(Boolean));
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const ps = panes();
    const list = spaces();
    this.prune(list, cx);
    const rows = G.entries(list, groupState());
    const jumping = Boolean(shared("quickjump"));
    const end = this.over?.ok && this.over.kind === "end";
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).flex_none().pl(16).pr(10).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .when(collapsed, (el) => el.px(0).justify_center())
        .when(!collapsed, (el) => el.child(div().font_semibold().child("Spaces")))
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("mod.open", { name: "chat-space" })).child(svg(`${ICON}/plus.svg`).size(14))))
      .child(v_flex().id("spaces-list").flex_1().min_h(0).px(collapsed ? 0 : 8).pb(14).gap(2).overflow_y_scrollbar()
        .when(collapsed, (el) => el.items_center())
        .on_window_mouse_move((e, cx) => this.dragMove(e, cx))
        .on_window_mouse_up("left", (_e, cx) => this.dragEnd(cx))
        .when(collapsed, (el) => el.children(G.flatten(rows).map((s) => this.cell(s, ps, t))))
        .when(!collapsed, (el) => el
          .children(rows.map((e) => e.kind === "space" ? this.card(e.space, ps, t) : this.group(e, ps, t, jumping)))
          // Below everything: a drop here leaves the space (or group) last, ungrouped.
          .child(div().id("spaces-end").relative().flex_1().min_h(28)
            .on_mouse_move((_e, cx) => this.hover({ kind: "end" }, cx))
            .when(end, (d) => d.child(this.dropLine(t, false))))));
  }
}
