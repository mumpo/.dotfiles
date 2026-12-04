// cmd-shift-x: closes the focused space. A space on a claude worktree
// (<repo>/.claude/worktrees/<name>) asks whether to keep or remove the
// worktree (see remove()). Any other space is confirmed by the same dialog
// without the worktree choice.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, terminals, focused, exec, shared, setShared, notify } from "herdr";

const REMOVING = "space-close.removing";
const CLAUDE_WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/;

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || "";
}

export default class SpaceClose extends View {
  init(_props, cx) {
    this.cx = cx;
    this.handle = cx.focus_handle();
    this.space = spaces().find((s) => s.id === focused()?.space) ?? spaces().find((s) => s.active);
    if (!this.space) {
      if (props()?.overlay) closeOverlay(props().overlay);
      run("space.close", {});
      return;
    }
    // Any other space gets the same dialog without the worktree choice.
    this.plain = !CLAUDE_WORKTREE.test(place(this.space));
    this.handle.focus();
  }

  keep() {
    closeOverlay(props().overlay);
    run("space.close", { id: this.space.id, confirmed: true });
  }

  mark(on) {
    const { [this.space.id]: _, ...rest } = shared(REMOVING) || {};
    setShared(REMOVING, on ? { ...rest, [this.space.id]: { at: Date.now() } } : rest);
  }

  // The sidebar shows a bouncing trash can in place of the space's number while
  // this runs, and the space stays until the worktree is gone. Claude locks its
  // worktree ("claude session ...") while it runs, and that session is in this
  // very space: drop that lock, remove without --force (git itself refuses
  // modified or untracked files, submodules), put the lock back if it failed,
  // and only then close the space. The dialog stays up showing progress.
  remove() {
    if (this.busy) return;
    const space = this.space;
    const folder = place(space);
    this.busy = true;
    this.mark(true);
    this.cx.notify();
    this.cx.spawn(async (cx) => {
      const git = (args, cwd = folder) => exec("git", ["-C", cwd, ...args], { timeout: 600_000 })
        .then((r) => ({ ok: r.code === 0, out: r.stdout.trim(), err: (r.stderr || r.stdout || "").trim() }))
        .catch((e) => ({ ok: false, out: "", err: String(e) }));
      let error = "";
      try {
        const top = (await git(["rev-parse", "--show-toplevel"])).out;
        const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).out;
        const main = common.replace(/\/\.git\/?$/, "");
        if (!top || !common) throw new Error("Not a git checkout.");
        const list = (await git(["worktree", "list", "--porcelain"], main)).out;
        const entry = list.split(/\n\n+/).map((r) => r.split("\n")).find(([path]) => path === `worktree ${top}`);
        const lock = entry?.find((f) => f === "locked" || f.startsWith("locked "));
        if (lock && !/^locked claude session/.test(lock)) throw new Error(lock === "locked" ? "The worktree is locked." : `The worktree is locked: ${lock.slice(7)}`);
        if (lock) await git(["worktree", "unlock", top], main);
        const r = await git(["worktree", "remove", top], main);
        if (!r.ok) {
          if (lock) await git(["worktree", "lock", "--reason", lock.slice(7).trim(), top], main);
          throw new Error(r.err || "git worktree remove failed.");
        }
        run("space.close", { id: space.id, confirmed: true });
      } catch (e) { error = String(e?.message ?? e).replace(/^Error: /, ""); }
      this.mark(false);
      this.busy = false;
      closeOverlay(props().overlay);
      if (error) notify({ title: `Couldn't remove worktree ${space.name}`, body: error, level: "error", timeout: 15000 });
    });
  }

  render() {
    if (!this.space) return div();
    const t = theme();
    const button = (id, label, hint, primary, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1().border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
        .cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).gap(8).child(label).child(div().text_size(11).opacity(0.65).child(hint));
    return v_flex()
      .id("space-close")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (this.busy) {} // Esc and the rest wait until the removal is done
        else if (e.key === "enter") this.keep();
        else if (e.key === "r" && !this.plain) this.remove();
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full().min_h(0).p(18).gap(12).rounded(8).bg(t.popover).text_size(13)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child(this.plain ? "Close space?" : "Close space on a Claude worktree?")).child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().flex_1().min_h(0).text_color(t.muted).child(this.busy ? "Removing the worktree…" : this.plain ? `Close "${this.space.name}"?` : `Keep or remove the worktree of "${this.space.name}"?`))
      .when(!this.busy, (el) => el.child(h_flex().justify_end().gap(8).text_size(12)
        .child(button("cancel", "Cancel", "Esc", false, () => closeOverlay(props().overlay)))
        .when(!this.plain, (el) => el.child(button("remove", "Remove worktree", "r", false, () => this.remove())))
        .child(button("keep", this.plain ? "Close space" : "Keep worktree", "↵", true, () => this.keep()))));
  }
}
