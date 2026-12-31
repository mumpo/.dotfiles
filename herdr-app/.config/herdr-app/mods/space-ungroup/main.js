// cmd-shift-g: takes a space out of its group, just below it (props { space },
// else the shown space); props { group } dissolves that whole group, its spaces
// staying where they are (the group menu's Ungroup all). Draws nothing and closes
// itself. groups.js is a copy of mods/spaces-cards/groups.js (run its sync-groups.sh).

import { View, div } from "gpui-kit";
import { props, closeOverlay, spaces, focused, shared, setShared, run, notify, checking } from "herdr";
import * as G from "./groups.js";

export default class SpaceUngroup extends View {
  init(_props, cx) {
    if (checking()) return;
    const p = props() ?? {};
    cx.spawn(async () => {
      try {
        const result = p.group
          ? G.ungroupAll(shared(G.KEY), p.group)
          : G.ungroup(spaces(), shared(G.KEY), p.space ?? focused()?.space);
        if (!result) {
          if (!p.group) notify({ title: "Space groups", body: "This space isn't in a group.", level: "info", timeout: 2500 });
          return;
        }
        setShared(G.KEY, result.state);
        for (const m of result.moves) run("space.move", m);
      } finally {
        if (p.overlay) closeOverlay(p.overlay);
      }
    });
  }

  render() {
    return div();
  }
}
