import { View, div } from "gpui-kit";
import { checking, closeOverlay, focused, home, notify, props, run, spaces } from "herdr";

async function waitFor(cx, lookup) {
  for (let i = 0; i < 160; i++) {
    const value = lookup();
    if (value) return value;
    await cx.sleep(50);
  }
  throw new Error("Timed out opening the chat space.");
}

export default class ChatSpace extends View {
  init(_, cx) {
    if (checking()) return;
    const {overlay, folder} = props();
    const current = spaces().find(s => s.active);
    const cwd = folder || focused()?.cwd || current?.folder || home();
    cx.spawn(async cx => {
      try {
        if (!folder && current?.machine) {
          run("space.new", {machine: current.machine});
          return;
        }
        // space.new only accepts terminal tabs. Use a uniquely named placeholder
        // and close that exact tab once the native pane exists.
        const slot = Date.now().toString(36) + Math.random().toString(36).slice(2);
        const marker = "Opening chat " + slot;
        run("space.new", {folder: cwd, machine: "", tab: marker, argv: ["/bin/sleep", "60"]});
        const space = await waitFor(cx, () => spaces().find(s => s.tabs.some(t => t.name === marker)));
        const placeholder = space.tabs.find(t => t.name === marker).id;
        run("tab.new", {space: space.id, mod: "chat", name: "Chat " + slot, props: {slot, cwd, space: space.id}});
        await waitFor(cx, () => spaces().find(s => s.id === space.id)?.tabs.some(t => t.id !== placeholder && (t.name === "Chat" || t.name === "Chat " + slot)));
        run("tab.close", {id: placeholder, confirmed: true});
      } catch (e) { notify({title:"New chat space", body:String(e), level:"error"}); }
      finally { if (overlay) closeOverlay(overlay); }
    });
  }
  render() { return div(); }
}
