import { View, div, image, svg } from "gpui-kit";
import { Textarea, TextareaState, ScrollHandle, TextView, InputState, Input, EditorState, Editor, Popover, Popup, HoverCard, h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, home, notify, panes, pickFiles,
  nextCommand, playSound, props, readTextFile, run, setShared, settings, shared, spaces, theme, watchFolder, window,
  writeTextFile } from "herdr";

const FONT = "Inter Variable";
const REQUESTS = "data/chat-requests";
const HINT = "Ask anything, @ to mention files, / for commands";
const nameOf = a => a === "claude" ? "Claude Code" : "Codex";
const EFFORT_SHORT = { low: "Low", medium: "Med", high: "High", auto: "Auto" };
const shortEffort = e => e ? (EFFORT_SHORT[e] || e) : null;
// Orca-style permission modes. The stored option is the key; providers.py maps it per agent.
const MODES = [
  {key:"ask", label:"Ask for approval", icon:"perm-ask.svg"},
  {key:"edits", label:"Accept edits", icon:"perm-edits.svg"},
  {key:"auto", label:"Approve for me", icon:"perm-auto.svg"},
  {key:"plan", label:"Plan", icon:"perm-plan.svg"},
  {key:"full", label:"Full access", icon:"perm-full.svg", warn:true},
];
const modeOf = key => MODES.find(m => m.key === key) || MODES[0];
// Shift+Tab order; Full access is only reachable from the picker.
const CYCLE = ["ask", "edits", "auto", "plan"];
const kilo = n => n >= 1000 ? (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, "") + "k" : String(n);
const percent = (n, max) => (Math.round(n / max * 1000) / 10) + "%";
// 24-hour HH:mm, built by hand: the script engine's toLocale*String ignores the options.
const clock = (d, full = false) => {
  const p = n => String(n).padStart(2, "0");
  const time = p(d.getHours()) + ":" + p(d.getMinutes());
  return full ? d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + time : time;
};
const token = () => Date.now().toString(36) + Math.random().toString(36).slice(2);
const imagePath = p => /\.(png|jpe?g|gif|webp|svg)$/i.test(p);
const cwdLabel = cwd => {
  const parts = (cwd || "").split("/").filter(Boolean);
  if (parts.length >= 4 && parts[parts.length - 2] === "worktrees" && parts[parts.length - 3] === ".claude")
    return parts[parts.length - 4];
  return parts[parts.length - 1] || "/";
};

function newTab(space, cwd, fork) {
  const slot = token();
  run("tab.new", {mod:"chat", name:"Chat " + slot, space, props:{space, cwd, slot, fork}});
}

const openaiIcon = () => theme().is_dark ? "mods/chat/openai.svg" : "mods/chat/openai-dark.svg";

function button(label, fn, id = label) {
  const t = theme();
  return div().id(id).px(8).py(4).rounded(6).text_size(12).text_color(t.foreground)
    .cursor_pointer().hover(s => s.bg(t.hover)).on_click((_, cx) => fn(cx)).child(label);
}

const OUTPUT_LINES = 14;
// Fenced code: the code view's names for fence tags it doesn't know (it reads TS/TSX well enough as JS),
// and its text size; its rows are 1.6× that, which sizes each block to its lines.
const FENCE_LANG = { ts:"js", tsx:"js", jsx:"js", mjs:"js", cjs:"js", mts:"js", cts:"js", typescript:"js",
  shell:"bash", console:"bash", shellscript:"bash", yml:"yaml", toml:"yaml", jsonc:"json" };
const CODE_SIZE = 13;

const ago = seconds => {
  const s = Math.max(0, Date.now() / 1000 - seconds);
  for (const [unit, size] of [["d", 86400], ["h", 3600], ["m", 60]]) if (s >= size) return Math.floor(s / size) + unit + " ago";
  return "just now";
};
const clip = (text, n) => text.length > n ? text.slice(0, n).trimEnd() + "…" : text;

const BUILTIN_COMMANDS = {
  resume: "Resume a previous conversation",
  clear: "Clear the session and start a new one",
  compact: "Summarize the conversation to free up context",
  model: "Choose the model",
  effort: "Set the reasoning effort",
  permissions: "Change the permission mode",
  mcp: "Manage MCP servers",
  "add-dir": "Add a working directory for file access",
};
const MCP_DOT = {connected: "#2ea043", "needs-auth": "#e5b73b", failed: "#f85149"};
const MCP_DETAIL = {pending: "Connecting…", "needs-auth": "Needs sign-in", failed: "Failed", disabled: "Disabled"};
// How long a click's own spinner shows before the worker reports the op as busy itself.
const MCP_ECHO = 1500;
const MCP_ROW = 40, MCP_LIST_MAX = 320;

const base = p => String(p || "").split("/").pop();
// The family without a weight in its name ("… Mono Light" → "… Mono"), so font_weight picks the face.
const monoFamily = f => String(f || "").replace(/ (Thin|ExtraLight|Light|Regular|Medium|SemiBold|Bold|ExtraBold|Black)$/i, "");const lineDiff = (old, new_) => [
  ...(old ? old.split("\n").map(l => "-" + l) : []), ...(new_ ? new_.split("\n").map(l => "+" + l) : [])];
const tally = lines => ({added:lines.filter(l => l[0] === "+" && !l.startsWith("+++")).length,
  removed:lines.filter(l => l[0] === "-" && !l.startsWith("---")).length});

// Normalise Codex and Claude tool items into one shape for display.
function describeTool(tool) {
  const text = v => typeof v === "string" ? v : v == null ? "" : JSON.stringify(v, null, 2);
  const input = tool.input || {};
  const edit = (path, diff, output = "") => ({kind:"edit", label:"Edited", name:base(path), path, title:path,
    code:"", output, diff, ...tally(diff)});
  if (tool.type === "commandExecution")
    return {kind:"command", title:tool.command || "", code:tool.command || "", output:tool.aggregatedOutput || ""};
  if (tool.type === "contextCompaction") return {kind:"other", label:"Compacted", name:"conversation", title:"Compacted conversation", code:"", output:""};
  if (tool.type === "fileChange") {
    const changes = tool.changes || [];
    const diff = changes.flatMap(c => (c.diff || "").split("\n").filter(Boolean));
    return edit(changes.map(c => c.path).filter(Boolean).join(", ") || "File change", diff);
  }
  if (tool.type === "tool_use" || tool.type === "tool_result") {
    const output = Array.isArray(tool.content)
      ? tool.content.map(b => b?.text ?? text(b)).join("\n") : text(tool.content);
    if (tool.name === "Bash")
      return {kind:"command", title:input.command || "", code:input.command || "", output};
    if (isAgentTool(tool))
      return {kind:"agent", title:input.description || tool.agent?.description || "Subagent", code:input.prompt || "", output};
    if (tool.name === "Edit") return edit(input.file_path, lineDiff(input.old_string, input.new_string));
    if (tool.name === "MultiEdit")
      return edit(input.file_path, (input.edits || []).flatMap(e => lineDiff(e.old_string, e.new_string)));
    if (tool.name === "Write") return edit(input.file_path, lineDiff("", input.content));
    if (tool.name === "NotebookEdit") return edit(input.notebook_path || input.file_path, lineDiff("", input.new_source));
    if (tool.name === "Read")
      return {kind:"read", label:"Read", name:base(input.file_path), path:input.file_path, title:input.file_path || "Read", code:"", output};
    if (["Grep", "Glob", "LS"].includes(tool.name)) {
      const arg = input.pattern || input.path || "";
      return {kind:"read", label:tool.name === "LS" ? "Listed" : "Searched", name:arg, title:tool.name + " " + arg, code:"", output};
    }
    const arg = input.file_path || input.pattern || input.path || input.url || input.query || input.description || "";
    return {kind:"other", title:[tool.name, arg].filter(Boolean).join(" "), code:text(tool.input), output};
  }
  return {kind:"other", title:tool.type || "Tool", code:"", output:text(tool)};
}

const isAgentTool = tool => tool.name === "Agent" || tool.name === "Task";
const human = s => s ? (s[0].toUpperCase() + s.slice(1)).replace(/[-_]+/g, " ") : "";
const duration = ms => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
  return Math.floor(s / 3600) + "h " + Math.floor(s % 3600 / 60) + "m";
};
// claude-haiku-5-5 → Haiku 5.5; an alias (haiku) → Haiku.
const modelName = id => {
  const m = /^(?:claude-)?([a-z]+)(?:-(\d+)(?:-(\d{1,2}))?)?/.exec(id || "");
  if (!m) return id || "";
  return human(m[1]) + (m[2] ? " " + m[2] + (m[3] ? "." + m[3] : "") : "");
};
const toolText = content => Array.isArray(content) ? content.map(b => b?.text ?? "").join("\n") : typeof content === "string" ? content : "";

// One subagent as the UI draws it, from its Agent tool record (task events folded in by the worker).
function agentView(id, tool, live) {
  const a = tool.agent || {}, input = tool.input || {};
  const background = a.background ?? Boolean(input.run_in_background);
  let state;
  if (a.status && a.status !== "running") state = a.status === "completed" ? "done" : a.status === "failed" ? "failed" : "stopped";
  else if (tool.tool_use_id && !background) state = tool.is_error ? "failed" : "done";
  else if (live) state = "running";
  else state = a.task || !tool.tool_use_id ? "stopped" : "done";
  const elapsed = state === "running" ? (a.started ? Date.now() - a.started : null)
    : a.elapsed ?? (a.ended && a.started ? a.ended - a.started : null);
  return {id, tool, state, elapsed, tokens: a.tokens ?? null, title: input.description || a.description || "Subagent",
    type: a.type || input.subagent_type || "", prompt: a.prompt || input.prompt || "", model: a.model || input.model || "",
    activity: a.activity || "", result: tool.tool_use_id ? toolText(tool.content) : "", endPos: a.endPos,
    log: a.log || {text: "", tools: {}}};
}
const STATE_LABEL = {running: "Running", done: "Completed", failed: "Failed", stopped: "Stopped"};

// The plan of an accepted ExitPlanMode call (a denied one comes back as an error).
const acceptedPlan = tool => tool.name === "ExitPlanMode" && tool.tool_use_id && !tool.is_error ? tool.input?.plan || "" : "";
const dismissedPlan = tool => tool.name === "ExitPlanMode" && tool.tool_use_id && tool.is_error ? tool.input?.plan || "" : "";

function groupLabel(items) {
  const counts = new Map();
  for (const d of items) counts.set(d.kind, (counts.get(d.kind) || 0) + 1);
  const plural = (c, w) => c + " " + w + (c === 1 ? "" : "s");
  const words = {command:["ran", "command"], read:["read", "file"], edit:["edited", "file"], agent:["ran", "agent"], other:["used", "tool"]};
  if (counts.size === 1 && counts.has("other")) return "Ran " + plural(items.length, "action");
  const parts = [...counts].map(([k, c]) => words[k][0] + " " + plural(c, words[k][1]));
  const text = parts.length < 3 ? parts.join(" and ") : parts.slice(0, -1).join(", ") + ", and " + parts.at(-1);
  return text[0].toUpperCase() + text.slice(1);
}

export default class Chat extends View {
  init(_, cx) {
    // Tab is a window-level "focus next" binding that fires before on_key_down, so it needs its own action.
    cx.bind_keys([{keystroke: "tab", action: "chat.complete", context: "ChatComposer"},
      {keystroke: "shift-tab", action: "chat.cycleMode", context: "ChatComposer"},
      // A focused field's own cut binding beats keys.json, so Cmd+X there needs its own action too.
      {keystroke: "cmd-x", action: "chat.cutOrClose", context: "ChatComposer > Input"}]);
    const p = props() || {};
    this.cwd = p.cwd || focused()?.cwd || home();
    this.space = p.space || focused()?.space;
    this.slot = p.slot;
    this.options = {};
    this.files = [];
    this.images = [];
    this.names = {};
    this.matches = [];
    this.expanded = {};
    // Whole tool outputs fetched on demand, by chat:message:tool; and the fetches in flight.
    this.full = {};
    this.loading = {};
    this.catalog = {};
    this.composerFocused = false;
    this.agents = ["codex", "claude"];
    this.generation = 0;
    this.agent = shared("chat.agent." + this.space) || shared("chat.agent") || "codex";
    this.input = this.newInput(HINT);
    this.modelSearch = InputState.new({placeholder: "Search all models and agents…"});
    this.denyNote = InputState.new({placeholder: "Or tell the agent what to do instead…"});
    // Enter in the note denies with it; empty, Enter allows.
    this.denyNote.on("submit", (_, cx) => {
      if (this.chat?.approval?.name === "AskUserQuestion") return;
      const message = this.denyNote.value().trim();
      this.decide(cx, !message, {message});
    });
    // The plan card swaps its default action while feedback is typed.
    this.denyNote.on("change", (_, cx) => cx.notify());
    this.modelSearch.on("change", (_, cx) => cx.notify());
    // Clarifying-question cards: picked labels per question index, and an "Other" field per question.
    this.picked = {};
    this.step = 0;
    // InputState can't be created during render, so keep a pool (AskUserQuestion allows at most 4 questions).
    this.others = Array.from({length: 4}, () => InputState.new({placeholder: "Other…"}));
    // Typing an "Other" answer to a single-choice question replaces the picked option.
    this.others.forEach((input, i) => input.on("change", (_, cx) => {
      if (!input.value().trim() || this.chat?.approval?.details?.questions?.[i]?.multiSelect || !this.picked[i]?.length) return;
      this.picked[i] = [];
      cx.notify();
    }));
    // /resume modal: this.sessions is null while closed.
    this.sessions = null;
    this.sessionSearch = InputState.new({placeholder: "Search sessions"});
    this.sessionScroll = ScrollHandle.new();
    this.sessionSearch.on("change", (_, cx) => this.loadSessions(cx, 140));
    this.sessionSearch.on("submit", (_, cx) => this.openSession(cx));
    for (const s of [this.modelSearch, this.denyNote, ...this.others, this.sessionSearch]) this.trackField(s);
    this.scroll = ScrollHandle.new();
    // The /mcp panel: open or not, ops clicked here (name → {op, at}), the row under the pointer, and the server
    // whose sign-in this view asked for (its page opens once the agent hands over the URL).
    this.mcpOpen = false;
    this.mcpClicked = {};
    this.mcpHover = null;
    this.mcpSignIn = null;
    // The subagent drawer: {msg, id} of the Agent call it shows, null while closed.
    this.drawer = null;
    this.drawerScroll = ScrollHandle.new();
    // Code views of the fenced blocks, by block id. EditorState can't be made during render, so a render
    // lists the blocks it drew (codeNext) and a timer right after it makes the missing ones and frees the rest.
    this.code = new Map();
    this.codeWanted = new Map();
    this.codeNext = null;
    // Following the tail, or free (the user scrolled away); unread = replies arrived while free.
    this.follow = true; this.unread = false; this.seen = "";
    if (checking()) return;
    if (p.overlay) {
      const current = spaces().find(s => s.active);
      if (current?.machine) notify({title:"Chat is available in local spaces."});
      else if (current) {
        // From a chat pane, start where that chat is now (the host keeps its launch folder); from a review, in its repo.
        const pane = panes().find(x => x.pane === focused()?.pane);
        const chatCwd = pane && !pane.terminal ? (shared("chat.cwd")?.[pane.tab] ?? shared("review.root")?.[pane.tab] ?? shared("markdown.root")?.[pane.tab]) : null;
        newTab(current.id, chatCwd || focused()?.cwd || current.folder || home());
      }
      else run("mod.open", {name:"chat-space"});
      closeOverlay(p.overlay);
      return;
    }
    this.wireInput(this.input);
    this.task(cx, async cx => {
      // init can precede the host's tab snapshot. Focus still belongs to the old
      // tab then, so identify the new pane by its unique launch name.
      const marker = "Chat " + this.slot;
      for (let attempt = 0; attempt < 30 && !this.tab; attempt++) {
        const list = attempt === 0 ? spaces() : JSON.parse((await exec("herdr-app", ["ls"])).stdout).spaces;
        const tabs = list.find(s => s.id === this.space)?.tabs || [];
        const named = tabs.find(t => t.name === marker);
        const saved = shared("chat.tab." + this.slot);
        this.tab = named?.id || tabs.find(t => t.id === saved)?.id;
        if (!this.tab) await cx.sleep(50);
      }
      if (!this.tab) throw new Error("Cannot identify this chat tab.");
      setShared("chat.tab." + this.slot, this.tab);
      if (!shared("chat.ready." + this.slot)) {
        this.rename("Chat");
        setShared("chat.ready." + this.slot, true);
      }
      // Only offer agents whose CLI is installed on this machine.
      try { this.agents = await this.call("agents", {}); } catch (e) {}
      if (!this.agents.includes(this.agent)) this.agent = this.agents[0];
      this.restore(await this.call("open", {agent:this.agent, fork:p.fork}));
      this.publish();
      this.setCwd(this.chat.cwd || this.cwd, cx);
      this.loadCatalog(cx);
      this.opened = true;
      this.takeInbox();
      cx.spawn(async cx => this.serveRequests(cx));
    });
    this.input.focus();
    cx.spawn(async () => {
      for (;;) if (await nextCommand() === "focus") this.input.focus();
    });
    // A hidden copy is not rendered, so watch tab focus on a timer (which keeps running while hidden)
    // instead of render: switching back to this tab then focuses the textarea on the rising edge.
    cx.timer.every(100, cx => {
      // Another activity (the Dashboard) covering Spaces counts as unfocused, so coming back is a rising edge too.
      const tabFocused = this.tab != null && focused()?.tab === this.tab && (shared("activity.current") ?? "spaces") === "spaces";
      if (tabFocused && !this.tabFocused) {
        this.input.focus();
        if (this.follow) { this.stick = true; cx.notify(); }
      }
      this.tabFocused = tabFocused;
      // Render's focus call can precede the note field's mount: focus it again once it exists.
      const a = this.chat?.approval;
      if (a && !("allow" in a) && a.name !== "AskUserQuestion" && this.noteFocused !== a.token && this.approvalToken === a.token) {
        this.noteFocused = a.token;
        this.denyNote.focus();
      }
      this.takeInbox();
    });
    cx.timer.every(300, cx => {
      if (this.hidden && this.settled) { this.hidden = false; cx.notify(); }
      // Layout can finish growing after a chunk lands (the last chunk, the action row and
      // timestamp appearing): keep following the tail for a few more ticks.
      if (this.tail > 0 && this.follow) { this.tail--; this.stick = true; cx.notify(); }
      // Scrolling back to the bottom resumes following.
      if (!this.follow && !this.glideTask && this.atBottom(8)) { this.follow = true; this.unread = false; cx.notify(); }
      this.syncStatus();
      if (this.chat && this.syncPlaceholder()) cx.notify();
      const auth = this.chat?.mcp?.auth;
      if (auth && this.mcpSignIn === auth.name && this.mcpOpened !== auth.token) {
        this.mcpOpened = auth.token; this.mcpSignIn = null;
        cx.open_url(auth.url);
      }
      // An open background command's output: every second while it runs, and once more after it ends.
      if (this.drawer && this.output && ++this.outputTick % 3 === 0) {
        const running = this.backgroundTools().has(this.drawer.id);
        if (running || !this.outputDone) { if (!running) this.outputDone = true; this.loadOutput(cx); }
      }
      if (!this.chat || this.busy || this.polling) return;
      const title = this.currentTitle();
      if (title && title !== this.observedTitle) {
        this.observedTitle = title;
        if (title !== this.chat.title) this.task(cx, async () => {
          this.chat = await this.call("title", {title});
        });
        return;
      }
      // The agent may retitle the conversation just after its turn ends: keep asking for a few more ticks.
      // Its process stays up between turns and can start one of its own (a background task reporting back), or
      // leave a prompt suggestion: look in on it every few ticks.
      // The MCP panel follows the worker's answers as they come.
      if (!this.chat.job && !this.mcpOpen) {
        if (this.titleRecheck > 0) this.titleRecheck--;
        else if (!this.chat.worker || (this.idleTicks = (this.idleTicks || 0) + 1) % 5) return;
      }
      this.polling = true;
      const version = this.generation;
      this.call("state").then(c => {
        if (version === this.generation) {
          // The agent may have switched branches during the turn.
          if (c.cwd && c.cwd !== this.cwd) this.setCwd(c.cwd, cx);
          else if (this.chat.job && !c.job) this.loadCheckout(cx);
          const ended = Boolean(this.chat.job) && !c.job;
          // Approving a plan switches the mode on the worker's side; follow it.
          if (c.options?.permission !== this.chat.options?.permission) this.options.permission = c.options?.permission;
          this.chat = c;
          if (ended) this.titleRecheck = 20;
          // Follow the agent's own title for the conversation, unless the tab was renamed by hand.
          if (!c.manualTitle && c.title !== "Chat" && c.title !== this.currentTitle() && this.currentTitle() === this.observedTitle) this.rename(c.title);
          if (this.follow) { this.stick = true; this.tail = ended ? 4 : 2; }
          else if (c.rev !== this.seen) this.unread = true;
        }
      }).catch(e => { this.error = String(e); }).finally(() => { this.polling = false; cx.notify(); });
    });
  }

  // The host only tracks terminal agents. Publish this chat's state (working / blocked / done) so
  // the tab and sidebar mods can draw it, and play the same sounds a CLI agent tab would.
  syncStatus() {
    if (!this.tab || !this.chat) return;
    const raw = this.chat.approval && !("allow" in this.chat.approval) ? "blocked" : this.chat.job ? "working" : "idle";
    const space = spaces().find(s => s.id === this.space);
    const seen = Boolean(space?.active && space.tabs.find(t => t.id === this.tab)?.active) && window()?.focused !== false;
    const prev = this.rawStatus;
    this.rawStatus = raw;
    if (prev !== undefined && prev !== raw) {
      const sound = raw === "blocked" ? "blocked" : raw === "idle" && prev === "working" ? "done" : null;
      if (raw === "idle") this.finished = true;
      if (sound && !seen && settings().sounds?.enabled !== false) playSound(sound);
    }
    if (seen || raw !== "idle") this.finished = false;
    const status = raw !== "idle" ? raw : this.finished ? "done" : null;
    const all = shared("chat.status") ?? {};
    if ((all[this.tab] ?? null) !== status) setShared("chat.status", {...all, [this.tab]: status});
  }
  currentTitle() {
    return spaces().find(s => s.id === this.space)?.tabs.find(t => t.id === this.tab)?.name;
  }
  // Tab and sidebar rows read this to show the selected agent's icon.
  publish() {
    if (!this.tab || shared("chat.tabagent")?.[this.tab] === this.agent) return;
    setShared("chat.tabagent", {...shared("chat.tabagent"), [this.tab]: this.agent});
  }
  // The chat's folder moves when the agent enters or leaves a worktree. Tell the sidebar
  // (it places a chat-only space by this) and refresh the folder row.
  setCwd(cwd, cx) {
    this.cwd = cwd;
    if (this.tab) setShared("chat.cwd", {...shared("chat.cwd"), [this.tab]: cwd});
    this.loadCheckout(cx);
  }
  atBottom(slack) { return this.scroll.offset().y + this.scroll.viewport_size().height >= this.scroll.content_size().height - slack; }
  followTail() { this.follow = true; this.unread = false; this.stick = true; this.tail = 2; }
  // Ctrl+D / Ctrl+U: glide half a page down (1) or up (-1), ease-out over ~140 ms.
  halfPage(dir, cx) {
    const view = this.scroll.viewport_size().height, max = Math.max(0, this.scroll.content_size().height - view);
    const from = this.scroll.offset().y;
    const target = Math.max(0, Math.min(max, (this.glide?.target ?? from) + dir * Math.floor(view / 2)));
    this.glideTask?.cancel();
    if (dir < 0 && this.follow) { this.follow = false; this.tail = 0; this.stick = false; this.seen = this.chat?.rev; }
    if (Math.abs(target - from) < 1) { this.glide = null; return; }
    const t0 = Date.now();
    this.glide = {target, y: from, dir};
    this.glideTask = cx.timer.every(16, cx => {
      const p = Math.min(1, (Date.now() - t0) / 140);
      this.glide.y = from + (target - from) * (1 - (1 - p) ** 3);
      if (p >= 1) { this.glideTask.cancel(); this.glideTask = null; }
      cx.notify();
    });
  }
  stopGlide() { this.glideTask?.cancel(); this.glideTask = null; this.glide = null; }
  rename(name) { if (this.tab) { this.observedTitle = name; run("tab.rename", {id:this.tab, name}); } }
  restore(chat) {
    this.chat = chat; this.stick = true; this.follow = true; this.unread = false;
    // Hide the transcript until the jump to the bottom has been laid out, so the
    // first frame at the top never shows.
    this.hidden = chat.messages.length > 0; this.settled = false;
    this.options = {...chat.options};
    this.agent = chat.agent;
    this.files = []; this.images = []; this.matches = []; this.edit = null; this.walk = null;
    this.menu = null; this.confirm = null; this.expanded = {}; this.drawer = null; this.mcpOpen = false;
    this.input.set_value("");
    // A new copy (a restart, a reload) hasn't seen the tab's name yet: unless the tab was renamed by hand, put the
    // chat's title on it; otherwise take its name as seen. Comparing against nothing would pass for a hand rename.
    if (chat.title !== "Chat" && (!chat.manualTitle || this.currentTitle() === "Chat")) this.rename(chat.title);
    else this.observedTitle = this.currentTitle();
  }
  // Text other mods hand this chat (the review tab's comments) through shared "chat.inbox",
  // keyed by tab id, or "slot:<slot>" for a chat they just opened: appended to the draft.
  takeInbox() {
    if (!this.opened || !this.tab) return;
    const inbox = shared("chat.inbox") || {};
    const keys = [this.tab, "slot:" + this.slot].filter(k => inbox[k]);
    if (!keys.length) return;
    const rest = {...inbox};
    for (const k of keys) delete rest[k];
    setShared("chat.inbox", rest);
    const now = this.input.value().replace(/\s+$/, "");
    const next = [now, ...keys.map(k => inbox[k].text)].filter(Boolean).join("\n\n");
    this.input.set_value(next);
    this.input.set_selected_range({start: next.length, end: next.length});
    this.input.focus();
  }
  // Messages the chat-tab CLI (~/.local/bin) sends this chat: it drops REQUESTS/inbox/<tab>.<id>.json, this
  // view sends it as a turn of its own (queued behind a running one) and answers in REQUESTS/outbox under the
  // same name. Sending through the view, not the bridge, keeps what it shows in step with the chat.
  async serveRequests(cx) {
    const root = appHome() + "/" + REQUESTS;
    await exec("mkdir", ["-p", root + "/inbox", root + "/outbox"]);
    for (;;) {
      const waiting = await this.serveRequest(root, cx);
      // Touching cx ends this loop once a reload has replaced the copy.
      cx.notify();
      if (waiting) { await cx.sleep(300); continue; }
      try { await watchFolder(root + "/inbox"); }
      catch { await cx.sleep(2000); }
    }
  }
  // Takes this tab's oldest request, if any. True when one may still be waiting (this one, or more after it).
  async serveRequest(root, cx) {
    const ls = await exec("ls", ["-1", root + "/inbox"]);
    const mine = ls.stdout.split("\n").filter(n => n.startsWith(this.tab + ".") && n.endsWith(".json")).sort();
    if (!mine.length) return false;
    if (this.busy || this.confirm) return true;
    const name = mine[0], path = root + "/inbox/" + name;
    const text = await readTextFile(path);
    await exec("rm", ["-f", path]);
    if (text === null) return true;
    let reply;
    this.busy = true; this.generation++;
    try {
      const r = JSON.parse(text);
      if (typeof r.text !== "string" || !r.text.trim()) throw new Error("Nothing to send.");
      const fresh = !this.chat.messages.length && !this.chat.native;
      if (r.agent && r.agent !== this.agent) {
        if (!fresh) throw new Error("This chat already talks to " + nameOf(this.agent) + ".");
        if (!this.agents.includes(r.agent)) throw new Error(r.agent + " isn't installed.");
        this.agent = r.agent; this.options = {}; this.publish(); this.loadCatalog(cx);
      }
      if (r.mode) {
        if (!MODES.some(m => m.key === r.mode)) throw new Error("Unknown mode " + r.mode + ".");
        this.setMode(r.mode);
      }
      const queued = Boolean(this.chat.job);
      this.chat = await this.call("send", {text: r.text.trim(), images: [], files: [], agent: this.agent, options: {...this.options}});
      if (fresh && this.currentTitle() === "Chat") this.rename(this.chat.title);
      this.followTail();
      reply = {ok: true, tab: this.tab, queued};
    } catch (e) {
      reply = {ok: false, error: String(e.message || e)};
    } finally { this.busy = false; }
    await writeTextFile(root + "/outbox/" + name, JSON.stringify(reply), null).catch(() => {});
    return true;
  }
  async call(action, payload = {}, options = {}) {
    const liveTabs = ["sessions","open"].includes(action) ? spaces().flatMap(s => s.tabs.map(t => t.id)) : undefined;
    // What this view already holds, so the bridge sends only what changed.
    const held = this.chat, known = held && {id: held.id, rev: held.rev, epoch: held.epoch, have: held.messages.length};
    const result = await exec("python3", ["-B", appHome() + "/mods/chat/bridge.py", action,
      JSON.stringify({slot:this.slot, cwd:this.cwd, tab:this.tab, liveTabs, known, ...payload})], options);
    if (result.code) throw new Error(result.stderr.trim() || action + " failed");
    const out = JSON.parse(result.stdout);
    if (out?.same) return held;
    if (out?.tail) {
      const {tail, start, base, ...rest} = out;
      return {...rest, messages: held.messages.slice(0, start).concat(tail)};
    }
    return out;
  }
  // A tool's whole output, when the bridge sent only a preview of it.
  loadFull(ref, k, cx) {
    if (this.loading[ref.key]) return;
    this.loading[ref.key] = true;
    cx.spawn(async cx => {
      try { this.full[ref.key] = await this.call("tool", {msg: ref.msg, id: ref.id}); this.expanded["f" + k] = true; }
      catch (e) { this.error = String(e.message || e); }
      delete this.loading[ref.key];
      cx.notify();
    });
  }
  task(cx, work) {
    if (this.busy) return;
    this.busy = true; this.error = ""; this.generation++;
    cx.spawn(async cx => {
      try { await work(cx); }
      catch (e) { this.error = String(e.message || e); }
      finally { this.busy = false; cx.notify(); }
    });
  }
  async close(cx) {
    if (this.tab && shared("chat.status")?.[this.tab]) setShared("chat.status", {...shared("chat.status"), [this.tab]: null});
    if (!this.slot || checking()) return;
    // On quit the tab is still there: the agent process keeps going, and the tab finds it when the app is back.
    // A closed tab may still be listed for a moment.
    await cx.sleep(60);
    if (!this.tab || !spaces().some(s => s.tabs.some(t => t.id === this.tab))) await this.call("close");
  }
  // "Main checkout" or the linked worktree's name for a git folder; null outside git.
  loadCheckout(cx) {
    cx.spawn(async cx => {
      try {
        const out = await exec("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], {cwd: this.cwd});
        const [dir, common] = out.stdout.trim().split("\n");
        if (out.code === 0 && dir && common) this.checkout = dir === common ? "Main checkout" : dir.split("/").pop();
        const head = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {cwd: this.cwd});
        this.branch = head.code === 0 ? head.stdout.trim() : null;
        // A detached HEAD reads "HEAD"; show the commit instead.
        if (this.branch === "HEAD") this.branch = (await exec("git", ["rev-parse", "--short", "HEAD"], {cwd: this.cwd})).stdout.trim();
      } catch (e) { this.checkout = null; this.branch = null; }
      cx.notify();
      // Open PR for the branch, if gh is installed and one exists.
      let pr = null;
      const cwd = this.cwd;
      try {
        const out = this.branch && await exec("gh", ["pr", "view", "--json", "number,url,state"], {cwd, timeout: 10000});
        if (out && out.code === 0) {
          const info = JSON.parse(out.stdout);
          if (info.state === "OPEN" && /^https:\/\//.test(info.url)) pr = {number: info.number, url: info.url};
        }
      } catch (e) {}
      // The folder may have changed while gh was running.
      if (cwd === this.cwd && pr?.url !== this.pr?.url) { this.pr = pr; cx.notify(); }
    });
  }
  loadCatalog(cx, agent = this.agent) {
    if (this.catalog[agent]) return;
    cx.spawn(async cx => {
      try { this.catalog[agent] = await this.call("catalog", {agent}); }
      catch (e) { this.error = String(e.message || e); }
      cx.notify();
    });
  }
  commands() {
    return [...new Set(["resume", "clear", "compact", "model", "effort", "permissions", "mcp", ...(this.agent === "claude" ? ["add-dir"] : []), ...(this.catalog[this.agent]?.commands || []), ...(this.chat?.commands || [])])];
  }
  suggest(cx) {
    const value = this.input.value();
    const version = this.suggestionVersion = (this.suggestionVersion || 0) + 1;
    this.menu = null; this.matches = []; this.choice = 0;
    if (this.walk?.shown === value) return cx.notify();
    const mention = !value.startsWith("!") && value.match(/(?:^|\s)@([^\s]*)$/);
    if (mention) {
      const query = mention[1];
      cx.timer.after(140, cx => {
        if (version !== this.suggestionVersion) return;
        this.call("files", {query}).then(rows => {
          if (version !== this.suggestionVersion) return;
          this.menu = "files";
          this.matches = rows;
          cx.notify();
        }).catch(e => { if (version === this.suggestionVersion) { this.error = String(e); cx.notify(); } });
      });
    } else if (/^\/[^\s]*$/.test(value)) {
      this.menu = "commands";
      this.matches = this.commands().filter(s => s.startsWith(value.slice(1)));
    }
    cx.notify();
  }
  select(item, cx) {
    if (this.menu === "commands") {
      if (item === "clear") return this.clear(cx);
      if (item === "resume") { this.input.set_value(""); this.menu = null; return this.openSessions(cx); }
      if (item === "mcp") { this.input.set_value(""); this.menu = null; return this.toggleMcp(cx); }
      if (["model","effort","permissions"].includes(item)) {
        this.input.set_value("");
        this.menu = item === "permissions" ? "permission" : item;
      } else {
        this.input.set_value("/" + item + " ");
        this.suggest(cx);
      }
    } else if (this.menu === "files") {
      if (!this.files.includes(item)) this.files.push(item);
      this.input.set_value(this.input.value().replace(/@[^\s]*$/, "@" + item + " "));
      this.suggest(cx);
    } else if (this.menu === "agent") {
      this.agent = item; this.options = {}; this.menu = null; this.publish(); this.loadCatalog(cx);
    } else {
      if (this.menu === "permission") this.setMode(item);
      else this.options[this.menu] = item === "Default" ? null : item;
      if (this.menu === "model") this.options.effort = null;
      this.menu = null;
    }
    this.input.focus(); cx.notify();
  }
  clear(cx) {
    this.input.set_value(""); this.menu = null; this.matches = [];
    this.task(cx, async () => {
      const c = await this.call("clear", {agent:this.agent});
      this.restore(c);
      this.rename(c.title);
      this.input.focus();
    });
  }
  resume(item, confirmed, cx) {
    this.task(cx, async () => {
      const c = await this.call("resume", {id:item.id, confirmed});
      if (c.confirmation) { this.confirm = item; return; }
      this.restore(c);
      if (c.cwd && c.cwd !== this.cwd) this.setCwd(c.cwd, cx);
      this.loadCatalog(cx);
      this.rename(c.title);
    });
  }
  openSessions(cx) {
    this.menu = null; this.matches = [];
    this.sessions = {scope: "project", rows: null, index: 0};
    this.sessionSearch.set_value("");
    this.sessionSearch.focus();
    this.loadSessions(cx);
  }
  closeSessions(cx) {
    this.sessions = null;
    this.input.focus();
    cx.notify();
  }
  setSessionScope(scope, cx) {
    if (this.sessions.scope === scope) return;
    this.sessions.scope = scope;
    this.loadSessions(cx);
    this.sessionSearch.focus();
  }
  loadSessions(cx, delay = 0) {
    const version = this.sessionsVersion = (this.sessionsVersion || 0) + 1;
    this.sessions.index = 0;
    cx.notify();
    cx.timer.after(delay, cx => {
      if (version !== this.sessionsVersion || !this.sessions) return;
      this.call("sessions", {scope: this.sessions.scope, query: this.sessionSearch.value()}).then(rows => {
        if (version !== this.sessionsVersion || !this.sessions) return;
        this.sessions.rows = rows;
        cx.notify();
      }).catch(e => { if (version === this.sessionsVersion) { this.error = String(e.message || e); this.closeSessions(cx); } });
    });
  }
  openSession(cx) {
    const row = this.sessions?.rows?.[this.sessions.index];
    if (!row) return;
    this.sessions = null;
    this.input.focus();
    this.resume(row, false, cx);
  }
  moveSession(step) {
    const count = this.sessions?.rows?.length || 0;
    if (!count) return;
    this.sessions.index = (this.sessions.index + step + count) % count;
    // The list interleaves project headings with rows; scroll to the row's child.
    this.sessionScroll.scroll_to_item(this.sessionChildren?.[this.sessions.index] ?? 0);
  }
  // Answer the pending permission request: allow, allow for the session, or deny (with a message).
  decide(cx, allow, extra = {}) {
    const a = this.chat?.approval;
    if (!a || "allow" in a) return;
    // The note's submit and the key handler can both fire for one Enter.
    if (this.decidedToken === a.token) return;
    this.decidedToken = a.token;
    this.denyNote.set_value("");
    this.task(cx, async () => { this.chat = await this.call("approve", {token:a.token, allow, ...extra}); });
  }
  // Entering Plan remembers the mode it came from, so approving the plan can go back to it.
  // The chosen mode, else the agent's own default (Claude's settings.json defaultMode).
  mode() { return modeOf(this.options.permission || this.catalog[this.agent]?.permission); }
  setMode(key) {
    const current = this.mode().key;
    if (key === "plan" && current !== "plan") this.options.prePlan = current;
    this.options.permission = key;
  }
  cycleMode(cx) {
    this.setMode(CYCLE[(CYCLE.indexOf(this.mode().key) + 1) % CYCLE.length]);
    cx.notify();
  }
  otherInput(i) {
    return this.others[i];
  }
  // Selected labels for a question, with the "Other" text counted as an answer.
  answerOf(q, i) {
    const other = this.otherInput(i).value().trim();
    const picked = this.picked[i] || [];
    return q.multiSelect ? [...picked, ...(other ? [other] : [])] : other ? [other] : picked;
  }
  sendAnswers(questions, cx) {
    const answers = {};
    for (const [i, q] of questions.entries()) {
      const a = this.answerOf(q, i);
      if (!a.length) return;
      answers[q.question] = a;
    }
    this.decide(cx, true, {answers});
  }
  stop(cx) { this.task(cx, async () => { this.chat = await this.call("stop"); }); }
  // /mcp opens the panel (from the last list the chat holds, refreshed by its agent process) or closes it.
  toggleMcp(cx) {
    this.mcpOpen = !this.mcpOpen;
    if (this.mcpOpen) this.mcpOp("list", null, {}, cx);
    this.input.focus();
    cx.notify();
  }
  mcpOp(op, name, extra, cx) {
    if (!this.chat) return;
    this.mcpClicked[name || ""] = {op, at: Date.now()};
    if (op === "auth") this.mcpSignIn = name;
    cx.spawn(async cx => {
      try { this.chat = await this.call("mcp", {op, name, agent: this.agent, ...extra}); }
      catch (e) { this.error = String(e.message || e); delete this.mcpClicked[name || ""]; }
      cx.notify();
    });
  }
  mcpBusy(name) {
    const clicked = this.mcpClicked[name || ""];
    return Boolean(this.chat?.mcp?.busy?.[name || ""] || (clicked && Date.now() - clicked.at < MCP_ECHO));
  }
  mcpRow(t, s, m) {
    const busy = this.mcpBusy(s.name), waiting = m?.auth?.name === s.name, hover = this.mcpHover === s.name;
    const on = s.status !== "disabled";
    const link = (id, label, fn) => div().id(id).px(8).py(3).rounded(6).text_size(12).text_color(t.muted).cursor_pointer()
      .hover(x => x.bg(t.raised).text_color(t.foreground)).on_click((_, cx) => { cx.stop_propagation(); fn(cx); }).child(label);
    const detail = waiting ? "Waiting for sign-in…" : s.status === "connected"
      ? s.tools + (s.tools === 1 ? " tool" : " tools") : MCP_DETAIL[s.status] || s.status;
    const row = h_flex().id("mcp-" + s.name).px(16).h(MCP_ROW).gap(10).items_center().flex_none()
      .on_hover((h, cx) => { if (h) this.mcpHover = s.name; else if (this.mcpHover === s.name) this.mcpHover = null; cx.notify(); })
      .child(div().size(8).rounded(4).flex_none().bg(MCP_DOT[s.status] || (s.status === "pending" ? t.working : t.dim)))
      .child(div().text_size(14).truncate().text_color(on ? t.foreground : t.muted).child(s.name))
      .child(div().id("mcp-detail-" + s.name).text_size(13).text_color(t.dim).flex_none()
        .when(Boolean(s.error), el => el.tooltip(s.error)).child(detail))
      .when(busy, el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .child(div().flex_1());
    if (waiting) row.child(link("mcp-reopen-" + s.name, "Open again", cx => cx.open_url(m.auth.url)));
    else if (!busy && s.auth === "signin") row.child(link("mcp-signin-" + s.name, "Sign in", cx => this.mcpOp("auth", s.name, {}, cx)));
    else if (!busy && hover && s.auth === "reauth") row.child(link("mcp-reauth-" + s.name, "Re-authenticate", cx => this.mcpOp("auth", s.name, {}, cx)));
    else if (!busy && hover && s.status === "failed") row.child(link("mcp-retry-" + s.name, "Reconnect", cx => this.mcpOp("reconnect", s.name, {}, cx)));
    if (s.toggle) row.child(div().id("mcp-switch-" + s.name).w(36).h(20).p(2).rounded(10).flex().flex_none().items_center()
      .when(on, el => el.justify_end()).bg(on ? t.foreground : t.raised).border_1().border_color(on ? t.foreground : t.border)
      .when(busy, el => el.opacity(0.5))
      .when(!busy, el => el.cursor_pointer().on_click((_, cx) => this.mcpOp("toggle", s.name, {enabled: !on}, cx)))
      .tooltip(on ? "Turn off" : "Turn on")
      .child(div().size(14).rounded(7).bg(on ? t.background : t.muted)));
    return row;
  }
  // The panel sits above the composer in the overlay layer, like the pickers: drawn in the composer's own tree it
  // would lie over the transcript, which takes the wheel, so its list could not scroll.
  withMcpPanel(t, composer) {
    return Popup.new("mcp-popup", composer).w_full().max_w(1080).anchor("bottom_left")
      .when(this.mcpOpen, el => el.content(div().pb(6).child(this.mcpPanel(t))));
  }
  mcpPanel(t) {
    const m = this.chat?.mcp, servers = m?.servers;
    const connected = (servers || []).filter(s => s.status === "connected").length;
    // A definite height, not just a cap: with max_h alone the area clips its rows but never scrolls them.
    const rows = servers?.length || 0;
    const list = v_flex().id("mcp-list").overflow_y_scrollbar().py(4)
      .when(rows > 0, el => el.h(Math.min(rows * MCP_ROW + 8, MCP_LIST_MAX)));
    if (!servers) list.child(h_flex().px(16).py(10).gap(8).items_center().text_size(13).text_color(t.dim)
      .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      .child(div().child("Loading…")));
    else if (!servers.length) list.child(div().px(16).py(10).text_size(13).text_color(t.dim).child("No MCP servers configured"));
    else for (const s of servers) list.child(this.mcpRow(t, s, m));
    return v_flex().id("mcp-panel").font_family(FONT).w(this.composerWidth || 600).rounded(12).border_1().border_color(t.border).bg(t.background)
      .shadow_sm().overflow_hidden()
      .child(h_flex().px(16).py(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(14).child("MCP servers"))
        .when(Boolean(servers), el => el.child(div().text_size(14).text_color(t.muted).child("· " + connected + " connected")))
        .when(this.mcpBusy(""), el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .child(div().flex_1())
        .child(div().id("mcp-close").p(4).rounded(6).cursor_pointer().text_color(t.muted)
          .hover(s => s.bg(t.raised).text_color(t.foreground)).tooltip("Close")
          .on_click((_, cx) => { this.mcpOpen = false; this.input.focus(); cx.notify(); })
          .child(svg("mods/chat/close.svg").size(16))))
      .when(Boolean(m?.notice), el => el.child(div().px(16).pt(8).text_size(13).text_color(t.muted).child(m.notice)))
      .when(Boolean(m?.error), el => el.child(div().px(16).pt(8).text_size(13).text_color("#f85149").child(m.error)))
      .child(list);
  }
  menuKey(event, cx) {
    // The textarea treats Cmd+X as cut, so the global cmd-x (pane.close) never
    // reaches the host while a chat tab is focused. Close the tab ourselves.
    if (event.key === "x" && event.modifiers?.platform && !event.modifiers?.shift && !event.modifiers?.alt && this.tab) {
      run("tab.close", {id: this.tab});
      cx.stop_propagation();
      return;
    }
    // The host's tab.new has no folder for a chat pane (no terminal), so it falls back to
    // the space's folder. Open the terminal tab in this chat's own folder instead.
    if (event.key === "t" && event.modifiers?.platform && !event.modifiers?.shift && !event.modifiers?.alt && this.space) {
      run("tab.new", {space: this.space, folder: this.cwd});
      cx.stop_propagation();
      return;
    }
    if (this.drawer && event.key === "escape" && this.menu !== "agent-switcher") {
      this.closeDrawer(cx);
      cx.stop_propagation();
      return;
    }
    if (!this.drawer && !this.sessions && (event.keystroke === "ctrl-d" || event.keystroke === "ctrl-u")) {
      this.halfPage(event.keystroke === "ctrl-d" ? 1 : -1, cx);
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.mcpOpen && event.key === "escape" && !this.menu && !this.sessions) {
      this.mcpOpen = false;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.sessions) {
      if (event.key === "escape") this.closeSessions(cx);
      else if (event.key === "up" || event.key === "down") this.moveSession(event.key === "up" ? -1 : 1);
      else return;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (event.key === "escape" && this.chat?.approval && !("allow" in this.chat.approval)) {
      this.decide(cx, false);
      cx.stop_propagation();
      return;
    }
    // Enter answers the card even when the note field doesn't hold the keyboard
    // (its focus can be lost to the composer); with a note typed, it denies with it.
    if (event.key === "enter" && !event.modifiers?.shift && !this.menu && !this.confirm
      && this.chat?.approval && !("allow" in this.chat.approval) && this.chat.approval.name !== "AskUserQuestion") {
      const message = this.denyNote.value().trim();
      this.decide(cx, !message, {message});
      cx.stop_propagation();
      return;
    }
    // Questions: Enter moves to the next question or sends the answers, alt+left goes back.
    if (this.chat?.approval?.name === "AskUserQuestion" && !("allow" in this.chat.approval) && !this.menu && !this.confirm) {
      const questions = this.chat.approval.details?.questions || [];
      const step = Math.min(this.step, Math.max(questions.length - 1, 0));
      if (event.key === "enter" && !event.modifiers?.shift) {
        if (step >= questions.length - 1) this.sendAnswers(questions, cx);
        else if (this.answerOf(questions[step], step).length) this.step = step + 1;
        cx.stop_propagation();
        cx.notify();
        return;
      }
      if (event.key === "left" && event.modifiers?.alt && step > 0) {
        this.step = step - 1;
        cx.stop_propagation();
        cx.notify();
        return;
      }
    }
    if (!this.menu && !this.confirm) {
      if ((event.key === "up" || event.key === "down") && !event.modifiers?.shift && !event.modifiers?.alt
        && !event.modifiers?.platform && !event.modifiers?.control && this.recallPrompt(event.key === "up" ? -1 : 1, cx)) {
        cx.stop_propagation(); cx.notify();
      } else if (event.key === "escape" && this.chat?.job) { this.stop(cx); cx.stop_propagation(); }
      else if (event.key === "right" && !event.modifiers?.shift && !event.modifiers?.alt && !event.modifiers?.platform
        && !event.modifiers?.control && this.acceptSuggestion(cx)) { cx.stop_propagation(); cx.notify(); }
      return;
    }
    if (event.key === "escape") {
      this.menu = null;
      this.confirm = null;
    } else if (this.menu && ["up", "down"].includes(event.key)) {
      const count = this.choices().length;
      if (!count) return;
      this.choice = ((this.choice || 0) + (event.key === "up" ? count - 1 : 1)) % count;
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  trackField(s) {
    s.on("focus", () => { this.field = s; });
    s.on("blur", () => { if (this.field === s) this.field = null; });
  }
  // Cmd+X in a field: cut the selection, or close the tab like everywhere else.
  cutOrClose(cx) {
    const s = this.field, sel = s?.selected_range();
    if (sel && sel.start !== sel.end) {
      cx.write_to_clipboard(s.value().slice(Math.min(sel.start, sel.end), Math.max(sel.start, sel.end)));
      s.replace("");
      return;
    }
    if (this.tab) run("tab.close", {id: this.tab});
  }
  newInput(placeholder) {
    const input = TextareaState.new({rows:2, placeholder});
    input.set_auto_grow(2, 8);
    return input;
  }
  wireInput(input) {
    input.on("change", (_, cx) => this.suggest(cx));
    input.on("focus", (_, cx) => { this.composerFocused = true; this.field = input; cx.notify(); });
    input.on("blur", (_, cx) => { this.composerFocused = false; if (this.field === input) this.field = null; cx.notify(); });
    input.on("submit", (e, cx) => {
      // Shift+Enter: the textarea has already inserted the newline itself.
      if (e.shift) return;
      else {
        // The textarea has already typed the Enter as a newline; take it back out.
        const at = this.input.selected_range().end, value = this.input.value();
        if (value[at - 1] === "\n") {
          this.input.set_value(value.slice(0, at - 1) + value.slice(at));
          this.input.set_selected_range({start: at - 1, end: at - 1});
        }
        this.submit(cx);
      }
    });
    input.on("paste_other", (_, cx) => this.task(cx, async () => {
      for (const {path, name} of await this.call("paste")) {
        if (name) this.names[path] = name;
        this.images.push(path);
      }
    }));
  }
  // The agent's guess at the next prompt (Claude's prompt suggestion), while there is nothing else to show.
  promptSuggestion() {
    const c = this.chat;
    return c?.suggestion && !c.job && this.edit == null && !this.menu && !this.input.value() ? c.suggestion : null;
  }
  // The suggestion shows as the composer's placeholder. A textarea's placeholder is fixed when it is made, so an
  // empty composer gets a new one with the other placeholder, keeping the keyboard.
  syncPlaceholder() {
    const wanted = this.promptSuggestion() || HINT;
    if (wanted === (this.placeholder ?? HINT) || this.input.value()) return false;
    const old = this.input, focused = this.composerFocused;
    this.input = this.newInput(wanted);
    this.wireInput(this.input);
    this.placeholder = wanted;
    old.release();
    if (focused) this.input.focus();
    return true;
  }
  // ↑/↓ on the composer's first/last line walk this chat's earlier prompts, like Claude Code's TUI; ↓ past the
  // newest gives back what was being typed. Editing a recalled prompt leaves the walk, so the next ↑ starts at the newest.
  recallPrompt(step, cx) {
    if (!this.composerFocused || !this.chat || this.edit != null) return false;
    const value = this.input.value(), {end} = this.input.selected_range();
    const walk = this.walk && this.walk.shown === value ? this.walk : null;
    if (step < 0 ? value.slice(0, end).includes("\n") : value.slice(end).includes("\n")) return false;
    if (!walk && (step > 0 || (value && end !== 0))) return false;
    // The list is fixed when the walk starts, so a prompt arriving mid-walk doesn't shift the positions.
    const prompts = walk ? walk.prompts : this.chat.messages.filter(m => m.role === "user" || m.role === "shell")
      .map(m => m.role === "shell" ? "!" + m.text : m.text).filter((text, i, all) => text && text !== all[i - 1]);
    const at = walk ? walk.at + step : prompts.length - 1;
    if (at < 0 || !prompts.length) return Boolean(walk);
    const text = at >= prompts.length ? walk.draft : prompts[at];
    this.walk = at >= prompts.length ? null : {at, prompts, draft: walk ? walk.draft : value, shown: text};
    this.input.set_value(text);
    // ↑ lands at the start so another ↑ keeps walking back; ↓ at the end.
    const cursor = step < 0 ? 0 : text.length;
    this.input.set_selected_range({start: cursor, end: cursor});
    this.suggest(cx);
    return true;
  }
  // Tab or → on an empty composer takes the suggestion into it, without sending.
  acceptSuggestion(cx) {
    const text = this.promptSuggestion();
    if (!text) return false;
    this.input.set_value(text);
    this.input.set_selected_range({start: text.length, end: text.length});
    this.suggest(cx);
    return true;
  }
  // Fill in the highlighted command (the first match until arrowed) without running it.
  complete(cx) {
    if (this.sessions) {
      this.setSessionScope(this.sessions.scope === "project" ? "all" : "project", cx);
      return true;
    }
    if (this.menu === "files") {
      const file = this.matches[this.choice || 0];
      if (file == null) return false;
      this.select(file, cx);
      const end = this.input.value().length;
      this.input.set_selected_range({start: end, end});
      return true;
    }
    const item = this.menu === "commands" ? this.choices()[this.choice || 0] : null;
    if (item == null) return this.acceptSuggestion(cx);
    const text = "/" + item + " ";
    this.input.set_value(text);
    this.input.set_selected_range({start: text.length, end: text.length});
    this.suggest(cx);
    return true;
  }

  submit(cx) {
    if (!this.chat || this.busy || this.confirm) return;
    const value = this.input.value().trim();
    if (/^\/clear\s*$/.test(value)) return this.clear(cx);
    if (/^\/resume\s*$/.test(value)) return this.openSessions(cx);
    if (/^\/mcp\s*$/.test(value)) { this.input.set_value(""); this.menu = null; return this.toggleMcp(cx); }
    const addDir = value.match(/^\/add-dir(?:\s+(.*))?$/);
    if (addDir) {
      this.menu = null; this.matches = [];
      this.task(cx, async () => {
        this.chat = await this.call("add_dir", {path:addDir[1] || "", agent:this.agent});
        this.input.set_value("");
      });
      return;
    }
    if (value.startsWith("!")) {
      const command = value.slice(1).trim();
      if (!command) return;
      this.task(cx, async () => {
        this.chat = await this.call("shell", {command, agent:this.agent, options:{...this.options}});
        this.input.set_value("");
        this.followTail();
      });
      return;
    }
    if (this.menu) {
      const choices = this.choices();
      if (choices.length) {
        this.select(choices[this.choice || 0] || choices[0], cx);
        return;
      }
    }
    if (!value && !this.images.length && !this.files.length) return;
    const payload = {text:value, images:[...this.images], imageNames:this.names, files:[...this.files], agent:this.agent,
      options:{...this.options}, edit:this.edit};
    this.task(cx, async () => {
      const first = !this.chat.messages.length;
      this.chat = await this.call("send", payload);
      setShared("chat.agent", this.agent); setShared("chat.agent." + this.space, this.agent);
      if (first && this.currentTitle() === "Chat") this.rename(this.chat.title);
      this.input.set_value(""); this.images = []; this.files = []; this.edit = null; this.walk = null;
      this.followTail();
    });
  }
  choices() {
    const claude = this.agent === "claude";
    const catalog = this.catalog[this.agent];
    const models = catalog?.models || {};
    switch (this.menu) {
      case "agent": return this.agents;
      case "model": return ["Default", ...Object.keys(models).filter(m => m !== "default")];
      case "effort": return ["Default", ...(models[this.options.model || catalog?.default] || [])];
      case "permission": return MODES.map(m => m.key);
      default: return this.matches;
    }
  }
  // The /resume modal: Project | All, a search box and one card per conversation, grouped by project.
  sessionsModal(t) {
    const s = this.sessions;
    const rows = s.rows || [];
    const tab = (scope, label) => div().id("sessions-" + scope).flex_1().py(7).flex().justify_center().cursor_pointer().text_size(13)
      .when(s.scope === scope, el => el.bg(t.raised)).hover(x => x.bg(t.hover))
      .on_click((_, cx) => this.setSessionScope(scope, cx)).child(label);
    const list = v_flex().id("sessions-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.sessionScroll);
    this.sessionChildren = [];
    let group = null, children = 0;
    rows.forEach((row, i) => {
      if (row.project !== group) {
        group = row.project;
        const count = rows.filter(r => r.project === group).length;
        list.child(h_flex().px(16).py(9).gap(8).items_center().justify_between().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().text_size(13).font_semibold().child(group))
          .child(div().px(8).rounded(10).border(1).border_color(t.border).text_size(12).text_color(t.muted).child(String(count))));
        children++;
      }
      this.sessionChildren[i] = children++;
      const meta = [row.agent === "claude" ? "Claude" : "Codex", row.count + " msgs", ago(row.updated), row.checkout].filter(Boolean);
      list.child(v_flex().id("session-" + row.id).px(16).py(12).gap(4).cursor_pointer().border_b(1).border_color(t.border)
        .when(i === s.index, el => el.bg(t.selected)).hover(x => x.bg(t.hover))
        .on_click((_, cx) => { s.index = i; this.openSession(cx); })
        .child(div().text_size(14).truncate().child(row.title || "Untitled"))
        .child(div().max_h(38).overflow_hidden().text_size(13).text_color(t.muted).child("Agent: " + clip(row.last, 220)))
        .child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
          .child(image(row.agent === "claude" ? "mods/chat/claude-star.svg" : openaiIcon()).w(14).h(14).flex_none())
          .child(div().truncate().child(meta.join("  ·  ")))));
    });
    if (!rows.length) list.child(div().px(16).py(14).text_size(13).text_color(t.dim).child(s.rows ? "No matching sessions" : "Loading…"));
    const hint = (key, label) => h_flex().gap(6).items_center()
      .child(div().px(6).rounded(4).bg(t.raised).child(key)).child(div().child(label));
    const modal = v_flex().id("sessions-modal").font_family(FONT).w_full().max_w(640).h_full().max_h(620).bg(t.background)
      .rounded(10).border(1).border_color(t.border).overflow_hidden().text_color(t.foreground)
      .on_click((_, cx) => cx.stop_propagation())
      .child(h_flex().px(16).pt(14).pb(10).items_start().justify_between()
        .child(v_flex().child(div().text_size(15).font_semibold().child("Resume session"))
          .child(div().text_size(13).text_color(t.dim).child("Conversation history")))
        .child(div().id("sessions-close").px(8).cursor_pointer().text_color(t.muted).hover(x => x.text_color(t.foreground))
          .on_click((_, cx) => this.closeSessions(cx)).child("×")))
      .child(h_flex().mx(16).rounded(8).border(1).border_color(t.border).overflow_hidden()
        .child(tab("project", "Project")).child(tab("all", "All")))
      .child(h_flex().mx(16).mt(10).mb(10).px(12).py(8).gap(8).items_center().rounded(8).border(2).border_color(t.accent)
        .child(div().text_color(t.dim).child("⌕")).child(Input.new(this.sessionSearch).flex_1().text_size(14)))
      .child(div().px(16).py(8).border_t(1).border_color(t.border).text_size(13).text_color(t.muted)
        .child(s.rows ? rows.length + (rows.length === 1 ? " session" : " sessions") : "Loading…"))
      .child(list)
      .child(h_flex().px(16).py(9).gap(14).border_t(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child(hint("↑↓", "Select")).child(hint("tab", "Project/All")).child(hint("↵", "Open")).child(hint("esc", "Close")));
    return div().id("sessions-backdrop").absolute().top(0).left(0).right(0).bottom(0).bg("#000000aa")
      .flex().items_center().justify_center().p(24)
      .on_mouse_down("left", (_, cx) => cx.stop_propagation())
      .on_scroll_wheel((_, cx) => cx.stop_propagation())
      .on_click((_, cx) => this.closeSessions(cx))
      .child(modal);
  }
  // Orca-style action group, shown where the actions happened in the reply: a dim
  // "Ran N commands ✓" header folding one-line rows; a lone action is just its row.
  actions(items, key, running) {
    const t = theme(), mono = settings().font_family, dim = t.dim;
    const icon = (file, size = 16) => svg("mods/chat/" + file).size(size).flex_none();
    const kindIcon = k => k === "command" ? "terminal.svg" : k === "edit" ? "pencil.svg" : k === "read" ? "eye.svg" : k === "agent" ? "robot.svg" : "tool.svg";
    const tail = d => running ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)
      : d?.failed ? div().text_color(t.blocked).child(icon("circle-x.svg", 14)) : icon("check.svg", 14);
    const title = (d, inline) => {
      if (!d.label) return div().min_w(0).text_size(14).truncate().child(oneLine(d));
      const el = h_flex().gap(8).items_center().min_w(0).text_size(14)
        .child(div().text_color(dim).flex_none().child(d.label))
        .child(div().min_w(0).truncate().text_color(t.foreground).child(d.name));
      if (d.kind === "edit") {
        if (d.added) el.child(div().text_color(t.ansi2).flex_none().child("+" + d.added));
        if (d.removed) el.child(div().text_color(t.ansi1).flex_none().child("-" + d.removed));
        if (inline) el.child(inline);
      }
      return el;
    };
    const oneLine = d => d.title.split("\n")[0] + (d.title.includes("\n") ? "…" : "");
    const detail = (d, k) => {
      // Regular weight whatever face the terminal font names; a copy button in the corner copies the whole text.
      const block = (id, body, text) => div().id(id).relative().w_full().rounded(10).border_1().border_color(t.border)
        .bg(t.chrome).pl(14).pr(40).py(10).font_family(monoFamily(mono)).font_weight(400).text_size(13)
        .overflow_hidden().child(body)
        .child(div().id("copy-" + id).absolute().top(6).right(6).p(4).rounded(6).cursor_pointer().text_color(dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Copy")
          .on_click((_, cx) => { cx.stop_propagation(); cx.write_to_clipboard(text); })
          .child(icon("copy.svg", 14)));
      const full = this.expanded["f" + k] && !d.lazy;
      const lines = d.output.split("\n");
      const long = lines.length > OUTPUT_LINES || Boolean(d.lazy);
      const body = v_flex().gap(6).pl(4).pb(6);
      if (d.kind === "edit") {
        const lines = v_flex().gap(0);
        for (const l of (d.diff || []).slice(0, 400)) lines.child(div().min_h(18)
          .text_color(l[0] === "+" ? t.ansi2 : l[0] === "-" ? t.ansi1 : t.dim).child(l || " "));
        return body.child(block("diff-" + k, d.diff?.length ? lines : "No changes recorded", (d.diff || []).join("\n")));
      }
      if (d.code) body.child(block("code-" + k, d.code, d.code));
      if (d.output) {
        body.child(block("out-" + k, long && !full ? lines.slice(0, OUTPUT_LINES).join("\n") : d.output, d.output));
        if (long) body.child(div().id("more-" + k).px(8).py(4).text_size(13).text_color(t.muted).cursor_pointer()
          .hover(s => s.text_color(t.foreground))
          .on_click((_, cx) => {
            if (d.lazy) return this.loadFull(d.lazy, k, cx);
            this.expanded["f" + k] = !full; cx.notify();
          })
          .child(full ? "Show less" : d.lazy ? (this.loading[d.lazy.key] ? "Loading…"
            : "Show full output (" + kilo(d.lazy.size) + " chars)") : "Show full output"));
      } else if (!d.code) body.child(div().text_size(13).text_color(dim).child("No output"));
      return body;
    };
    const row = (d, k, trailing) => {
      const shown = this.expanded[k];
      return h_flex().id("tool-" + k).gap(10).items_center().py(4).cursor_pointer().w_full()
        .text_color(dim).hover(s => s.text_color(t.foreground)).rounded(6)
        .on_click((_, cx) => { this.expanded[k] = !shown; cx.notify(); })
        .child(icon(kindIcon(d.kind)))
        .child(title(d))
        .child(trailing(d));
    };
    const group = v_flex().gap(4).w_full();
    if (items.length === 1) {
      const k = key + "-0", d = items[0];
      group.child(row(d, k, tail));
      if (this.expanded[k]) group.child(v_flex().ml(8).pl(14).border_l(1).border_color(t.border).child(detail(d, k)));
      return group;
    }
    const open = this.expanded["g" + key];
    const kinds = new Set(items.map(d => d.kind));
    const headIcon = kinds.size === 1 && kinds.has("command") ? "terminal.svg" : kinds.size === 1 && kinds.has("agent") ? "robot.svg"
      : kinds.size === 1 && kinds.has("other") ? "tool.svg" : "wrench.svg";
    group.child(h_flex().id("tools-" + key).gap(8).items_center().py(2).cursor_pointer().text_color(dim)
      .hover(s => s.text_color(t.foreground))
      .on_click((_, cx) => { this.expanded["g" + key] = !open; cx.notify(); })
      .child(icon(headIcon))
      .child(div().text_size(14).child(groupLabel(items)))
      .child(tail()));
    if (!open) return group;
    const list = v_flex().gap(2).ml(8).pl(14).border_l(1).border_color(t.border);
    items.forEach((d, n) => {
      const k = key + "-" + n, shown = this.expanded[k];
      const chevron = div().text_color(dim).child(icon(shown ? "chevron-down.svg" : "chevron-right.svg"));
      list.child(h_flex().id("tool-" + k).gap(10).items_center().py(4).cursor_pointer().w_full()
        .text_color(t.foreground).hover(s => s.bg(t.hover)).rounded(6)
        .on_click((_, cx) => { this.expanded[k] = !shown; cx.notify(); })
        .child(div().text_color(dim).child(icon(kindIcon(d.kind))))
        .child(d.kind === "edit" ? title(d, chevron) : div().flex_1().min_w(0).child(title(d)))
        .when(d.kind === "edit", el => el.child(div().flex_1())
          .child(div().id("copy-" + k).p(2).rounded(4).text_color(dim).hover(s => s.text_color(t.foreground))
            .tooltip("Copy path").on_click((_, cx) => { cx.stop_propagation(); cx.write_to_clipboard(d.path || d.title); })
            .child(icon("copy.svg"))))
        .when(d.kind !== "edit", el => el.child(div().text_color(dim).child(chevron))));
      if (shown) list.child(detail(d, k));
    });
    return group.child(list);
  }
  // The approved or dismissed plan, collapsed to a one-line preview; click to read it.
  planCard(plan, id, dismissed = false) {
    const t = theme(), key = "plan" + id, open = this.expanded[key];
    const first = plan.split("\n").map(l => l.replace(/^[#>*\-\s]+/, "")).find(Boolean) || "";
    return v_flex().id("approved-plan-" + id).w_full().my(10).rounded(10).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
      .child(h_flex().id("approved-plan-head-" + id).px(12).py(8).gap(10).items_center().cursor_pointer()
        .hover(s => s.bg(t.hover)).on_click((_, cx) => { this.expanded[key] = !open; cx.notify(); })
        .child(div().text_color(t.muted).child(svg("mods/chat/perm-plan.svg").size(16).flex_none()))
        .child(div().text_size(13).flex_none().child(dismissed ? "Dismissed plan" : "Approved plan"))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.dim).child(open ? "" : clip(first, 80)))
        .child(div().text_color(t.dim).child(svg("mods/chat/" + (open ? "chevron-down.svg" : "chevron-right.svg")).size(16).flex_none())))
      .when(open, el => el.child(div().id("approved-plan-body-" + id).px(14).pt(14).pb(12)
        .child(TextView.markdown("plan-msg-" + id, plan).font_family(FONT).raw_html(false).selectable(true)
          .on_link_click((url, cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); }))));
  }
  // A reply's text with its actions where they happened: slice the text at each action's recorded
  // position and put consecutive actions into one group. `msg` (the message index) turns Agent calls
  // into subagent rows; without it (a subagent's own transcript) they are plain actions.
  // `lead`: the `!` run this reply answers, its first action (actions the reply starts with join it).
  body(box, m, key, live, msg, lead) {
    const text = m.text || "", end = text.length;
    const groups = [], agentGroups = [];
    if (lead) groups.push({pos:0, items:[lead], raw:lead.running ? [{}] : [], id:"sh"});
    const describe = (id, tool) => {
      const key = msg != null && tool.more ? this.chat.id + ":" + msg + ":" + id : null;
      const loaded = key && this.full[key];
      const d = describeTool(loaded ? {...tool, ...loaded} : tool);
      if (key && !loaded) d.lazy = {key, msg, id, size: tool.more};
      return d;
    };
    for (const [id, tool] of Object.entries(m.tools || {})) {
      const pos = Math.min(tool.pos || 0, end), last = groups.at(-1);
      if (msg != null && isAgentTool(tool)) {
        // Agents launched together (same spot in the text) share one group.
        const view = agentView(id, tool, live), group = agentGroups.at(-1);
        if (group && group.start === pos) group.agents.push(view);
        else agentGroups.push({start:pos, agents:[view]});
        continue;
      }
      const plan = acceptedPlan(tool) || dismissedPlan(tool);
      // The approved or dismissed plan replaces its tool row and ends the group, so it sits where it was decided.
      if (plan) groups.push({pos, items:[], raw:[], plan, dismissed:Boolean(dismissedPlan(tool)), closed:true, id});
      else if (last && last.pos === pos && !last.closed) { last.items.push(describe(id, tool)); last.raw.push(tool); }
      else groups.push({pos, items:[describe(id, tool)], raw:[tool], id});
    }
    // A running group rides the end of the streaming text; once every agent in it is done it settles
    // where the reply had got to when the last one finished.
    for (const g of agentGroups) {
      g.running = g.agents.some(a => a.state === "running");
      g.pos = g.running ? end : Math.min(end, Math.max(g.start, ...g.agents.map(a => a.endPos ?? g.start)));
      g.id = "a" + g.agents[0].id;
    }
    const all = [...groups, ...agentGroups].map((g, n) => [g, n]).sort((x, y) => x[0].pos - y[0].pos || x[1] - y[1]).map(x => x[0]);
    const lastActions = groups.filter(g => g.items.length).at(-1);
    // A Claude tool is pending until its result; Codex items carry no result id, so the position decides.
    const pending = tool => tool.type === "tool_use" || tool.type === "tool_result" ? !tool.tool_use_id : true;
    const markdown = (s, id) => {
      // Preserve whole Markdown blocks for the native renderer; fenced blocks get a code view with a copy button.
      s.split(/(^`{3,}[^\n]*\n[\s\S]*?^`{3,}[ \t]*(?=\n|$))/gm).forEach((part, j) => {
        if (!part.trim()) return;
        if (j % 2) { box.child(this.codeBlock("code-" + id + "-" + j, part)); return; }
        box.child(TextView.markdown("msg-" + id + "-" + j, part).font_family(FONT).text_size(15).raw_html(false).selectable(true)
          .on_link_click((url,cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); }));
      });
    };
    let from = 0;
    for (const g of all) {
      markdown(text.slice(from, g.pos), key + "-" + from);
      const k = key + "-" + g.id;
      if (g.agents) box.child(this.agentsBlock(g.agents, k, msg));
      else if (g.items.length) box.child(this.actions(g.items, k,
        live && g === lastActions && g.pos >= text.trimEnd().length && g.raw.some(pending)));
      if (g.plan) box.child(this.planCard(g.plan, k, g.dismissed));
      from = Math.max(from, g.pos);
    }
    markdown(text.slice(from), key + "-end");
    // Codex proposes the plan as an item, not a tool call: its approval comes at the end of the turn.
    if (m.plan && !groups.some(g => g.plan)) box.child(this.planCard(m.plan, key + "-end"));
    else if (m.dismissedPlan && !groups.some(g => g.plan)) box.child(this.planCard(m.dismissedPlan, key + "-end", true));
    return box;
  }
  // A fenced block: a read-only code view highlighted by the fence's language, a copy button in its corner.
  // Until its view exists (the frame after it first shows) the code shows as plain text in the same box.
  codeBlock(id, fence) {
    const t = theme(), mono = monoFamily(settings().font_family);
    const tag = fence.match(/^`{3,}[ \t]*([^\s`]*)/)[1].toLowerCase();
    const code = fence.replace(/^[^\n]*\n/, "").replace(/\n?`{3,}[ \t]*$/, "");
    const language = FENCE_LANG[tag] ?? (tag || "text");
    this.codeWanted.set(id, {language, value: code});
    const have = this.code.get(id);
    const view = have && have.language === language && have.value === code ? Editor.new(have.state).size_full()
      : v_flex().font_family(mono).font_weight(400).text_size(CODE_SIZE)
        .children(code.split("\n").map(l => div().h(CODE_SIZE * 1.6).flex_none().whitespace_nowrap().child(l)));
    return div().id(id).relative().w_full().flex_none().rounded(10).border_1().border_color(t.border).bg(t.chrome)
      .pl(14).pr(40).py(10).overflow_hidden()
      .child(div().w_full().h(code.split("\n").length * CODE_SIZE * 1.6).child(view))
      .child(div().id(id + "-copy").absolute().top(6).right(6).p(4).rounded(6).cursor_pointer().text_color(t.dim)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Copy")
        .on_click((_, cx) => { cx.stop_propagation(); cx.write_to_clipboard(code); })
        .child(svg("mods/chat/copy.svg").size(14)));
  }
  // After a render: make the code views it lacked, free the ones it didn't draw. One timer at a time, working
  // from the latest render's list, so a view the frame on screen draws is never freed.
  syncCode(cx) {
    const wanted = this.codeWanted;
    this.codeWanted = new Map();
    const same = (c, w) => c && w && c.language === w.language && c.value === w.value;
    if (wanted.size === this.code.size && [...wanted].every(([id, w]) => same(this.code.get(id), w))) return;
    const pending = this.codeNext;
    this.codeNext = wanted;
    if (pending) return;
    cx.timer.after(0, cx => {
      const next = this.codeNext, t = theme(), font_family = monoFamily(settings().font_family);
      this.codeNext = null;
      for (const [id, c] of this.code) if (!same(c, next.get(id))) { c.state.release(); this.code.delete(id); }
      for (const [id, w] of next) if (!this.code.has(id)) this.code.set(id, {...w, state: EditorState.new({
        language: w.language, value: w.value, readonly: true, line_numbers: false, folding: false,
        font_family, font_size: CODE_SIZE,
        syntax: {keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6}})});
      cx.notify();
    });
  }
  // The status mark after a subagent's name: a spinner while it works, a check once done.
  agentMark(state) {
    const t = theme();
    if (state === "running") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    if (state === "done") return svg("mods/chat/check.svg").size(14).flex_none();
    return svg("mods/chat/close.svg").size(12).flex_none().text_color(state === "failed" ? t.ansi1 : t.dim);
  }
  agentMeta(parts) {
    const shown = parts.filter(Boolean);
    return shown.length ? [div().flex_none().text_color(theme().dim).child("· " + shown.join(" · "))] : [];
  }
  // Orca-style subagent rows: one agent is a single row; several launched together fold under
  // "Kicked off N subagents". Each row opens the agent's drawer; the eye shows on hover.
  agentsBlock(agents, key, msg) {
    const t = theme(), dim = t.dim;
    const robot = () => svg("mods/chat/robot.svg").size(16).flex_none();
    const row = (a, k) => {
      const hovered = this.agentHover === k;
      return h_flex().id("agent-" + k).gap(8).items_center().py(4).w_full().cursor_pointer().rounded(6)
        .text_color(dim).hover(s => s.text_color(t.foreground))
        .on_hover((h, cx) => { if (h) this.agentHover = k; else if (this.agentHover === k) this.agentHover = null; cx.notify(); })
        .on_click((_, cx) => this.openDrawer(msg, a.id, cx))
        .child(robot())
        .child(div().min_w(0).truncate().text_size(14).text_color(t.foreground).child(a.title))
        .child(this.agentMark(a.state))
        .children(this.agentMeta([a.state === "stopped" ? "Stopped" : a.state === "failed" ? "Failed" : null,
          a.elapsed != null ? duration(a.elapsed) : null, a.tokens != null ? kilo(a.tokens) + " tokens" : null]))
        .child(div().flex_1())
        .child(div().id("agent-open-" + k).p(4).rounded(6).flex_none().text_color(dim).opacity(hovered ? 1 : 0)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Open " + a.title)
          .on_click((_, cx) => { cx.stop_propagation(); this.openDrawer(msg, a.id, cx); })
          .child(svg("mods/chat/eye.svg").size(14)));
    };
    const block = v_flex().gap(2).w_full();
    if (agents.length === 1) return block.child(row(agents[0], key + "-0"));
    const open = this.expanded["ag" + key];
    const working = agents.filter(a => a.state === "running").length;
    const elapsed = Math.max(...agents.map(a => a.elapsed ?? 0));
    const tokens = agents.reduce((n, a) => n + (a.tokens ?? 0), 0);
    block.child(h_flex().id("agents-" + key).gap(8).items_center().py(4).cursor_pointer().text_color(dim)
      .hover(s => s.text_color(t.foreground))
      .on_click((_, cx) => { this.expanded["ag" + key] = !open; cx.notify(); })
      .child(robot())
      .child(div().text_size(14).text_color(t.foreground).child("Kicked off " + agents.length + " subagents"))
      .child(this.agentMark(working ? "running" : agents.every(a => a.state === "done") ? "done" : "stopped"))
      .children(this.agentMeta([working ? working + " working" : null, elapsed ? duration(elapsed) : null,
        tokens ? kilo(tokens) + " tokens" : null]))
      .child(svg("mods/chat/" + (open ? "chevron-down.svg" : "chevron-right.svg")).size(14).flex_none()));
    if (open) block.child(v_flex().gap(0).ml(8).pl(14).border_l(1).border_color(t.border)
      .children(agents.map((a, n) => row(a, key + "-" + n))));
    return block;
  }
  openDrawer(msg, id, cx) {
    this.drawer = {msg, id};
    this.output = null; this.outputTick = 0; this.outputDone = false;
    this.drawerScroll.scroll_to_item(0);
    this.menu = null;
    this.loadOutput(cx);
    cx.notify();
  }
  // Tool ids of what the agent left running past its turn.
  backgroundTools() {
    return new Set((this.chat?.background || []).map(b => b.tool).filter(Boolean));
  }
  // The message holding a tool call, by its id; newest first.
  toolRef(toolId) {
    const msgs = this.chat?.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].tools?.[toolId]) return {msg:i, id:toolId};
    return null;
  }
  openTask(task, cx) {
    const ref = task.tool && this.toolRef(task.tool);
    if (ref) this.openDrawer(ref.msg, ref.id, cx);
  }
  // A background command's output so far, while its drawer is open.
  loadOutput(cx) {
    const d = this.drawer, tool = d && this.chat?.messages?.[d.msg]?.tools?.[d.id];
    if (!tool || isAgentTool(tool) || this.outputLoading) return;
    this.outputLoading = true;
    cx.spawn(async cx => {
      try {
        const out = await this.call("output", {msg: d.msg, id: d.id});
        if (this.drawer?.msg === d.msg && this.drawer?.id === d.id) {
          // Follow the tail unless the user scrolled up to read.
          const s = this.drawerScroll;
          const atEnd = !this.output || s.offset().y + s.viewport_size().height >= s.content_size().height - 24;
          const grew = out.size !== this.output?.size;
          this.output = out;
          if (atEnd && grew) s.scroll_to_item(1);
        }
      } catch (e) { this.error = String(e.message || e); }
      this.outputLoading = false;
      cx.notify();
    });
  }
  backgroundIndicator(t, tasks) {
    const n = tasks.length;
    const trigger = h_flex().id("background-tasks").items_center().gap(6).flex_none().cursor_pointer()
      .hover(s => s.text_color(t.foreground)).tooltip(n === 1 ? "Show background task" : "Show background tasks")
      .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      .child(div().child(n + (n === 1 ? " background task" : " background tasks") + " running"));
    if (n === 1) return trigger.on_click((_, cx) => this.openTask(tasks[0], cx));
    const list = v_flex().id("background-list").font_family(FONT).w(320).max_h(320).overflow_y_scrollbar().p(6)
      .rounded(10).border(1).border_color(t.border).bg(t.background);
    tasks.forEach((b, i) => {
      const ref = b.tool && this.toolRef(b.tool), tool = ref ? this.chat.messages[ref.msg].tools[b.tool] : null;
      const agent = tool ? isAgentTool(tool) : b.type === "local_agent";
      list.child(h_flex().id("background-pick-" + i).h(32).px(10).gap(8).rounded(6).items_center().text_size(13)
        .text_color(t.foreground).when(Boolean(tool), el => el.cursor_pointer().hover(s => s.bg(t.hover))
          .on_click((_, cx) => this.openTask(b, cx)))
        .child(div().text_color(t.dim).child(svg("mods/chat/" + (agent ? "robot.svg" : "terminal.svg")).size(14).flex_none()))
        .child(div().flex_1().min_w(0).truncate().child(b.description || tool?.input?.command || "Background task")));
    });
    return Popover.new("pop-background").open(this.menu === "background").anchor("bottom_right")
      .on_open_change((open, cx) => { this.menu = open ? "background" : this.menu === "background" ? null : this.menu; cx.notify(); })
      .trigger(trigger).content(list);
  }
  stopTask(task, cx) { this.task(cx, async () => { this.chat = await this.call("stop", {task}); }); }
  closeDrawer(cx) {
    this.drawer = null;
    this.input.focus();
    cx.notify();
  }
  // Every subagent of the conversation, newest turn last, for the drawer's switcher and the composer count.
  allAgents() {
    const c = this.chat, out = [], bg = this.backgroundTools();
    (c?.messages || []).forEach((m, i) => {
      if (m.role !== "assistant") return;
      const live = Boolean(c.job) && i === c.messages.length - 1;
      for (const [id, tool] of Object.entries(m.tools || {}))
        if (isAgentTool(tool)) out.push({msg:i, ...agentView(id, tool, live || bg.has(id))});
    });
    return out;
  }
  // The bottom drawer: one subagent's status, prompt, transcript and result, or a background command's output.
  drawerView(t) {
    const c = this.chat, {msg, id} = this.drawer;
    const tool = c?.messages?.[msg]?.tools?.[id];
    if (!tool) return null;
    const task = (c.background || []).find(b => b.tool === id);
    return isAgentTool(tool) ? this.agentDrawer(t, msg, id, tool, task) : this.commandDrawer(t, id, tool, task);
  }
  // Status icon, title (with what follows it), a meta line, and Stop while it runs in the background.
  drawerHeader(t, {state, title, extras = [], meta, task}) {
    const statusIcon = state === "running"
      ? svg("mods/workspace-chrome/spinner.svg").size(14).flex_none().text_color(t.working).spin(900)
      : svg("mods/chat/" + (state === "failed" || state === "stopped" ? "circle-x.svg" : "circle-check.svg")).size(16).flex_none()
        .text_color(state === "done" ? "#2ea043" : state === "failed" ? t.ansi1 : t.dim);
    return h_flex().px(20).py(12).gap(10).items_start().border_b(1).border_color(t.border)
      .child(div().pt(4).child(statusIcon))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center().min_w(0)
          .child(div().min_w(0).truncate().text_size(16).font_semibold().child(title))
          .children(extras))
        .child(h_flex().gap(6).text_size(13).text_color(t.dim).child(div().child(meta))))
      .when(Boolean(task), el => el.child(div().id("drawer-stop").h(26).px(10).gap(6).flex().items_center().rounded(6)
        .border(1).border_color(t.border).cursor_pointer().text_size(12).text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Stop this background task")
        .on_click((_, cx) => this.stopTask(task.id, cx))
        .child(svg("mods/chat/stop.svg").size(12).flex_none()).child("Stop")))
      .child(div().id("drawer-close").p(4).rounded(6).cursor_pointer().text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Close")
        .on_click((_, cx) => this.closeDrawer(cx)).child(svg("mods/chat/close.svg").size(16)));
  }
  drawerFrame(t, header, ...body) {
    const drawer = v_flex().id("agent-drawer").absolute().left(0).right(0).bottom(0).h("82%").font_family(FONT)
      .bg(t.background).text_color(t.foreground).text_size(14).rounded_t(14).border_t(1).border_color(t.border).shadow_lg()
      .on_click((_, cx) => cx.stop_propagation())
      .child(header)
      .child(div().id("agent-drawer-body").flex_1().min_h(0).px(24).overflow_y_scrollbar().track_scroll(this.drawerScroll)
        .children(body));
    // The pane's 30px header row (layouts/github.json) sits above this view: reach up over it so the dimming is unbroken.
    return div().id("agent-backdrop").absolute().top(-30).left(0).right(0).bottom(0).bg("#00000066")
      .on_mouse_down("left", (_, cx) => cx.stop_propagation())
      .on_scroll_wheel((_, cx) => cx.stop_propagation())
      .on_click((_, cx) => this.closeDrawer(cx))
      .child(drawer);
  }
  agentDrawer(t, msg, id, tool, task) {
    const c = this.chat;
    const live = Boolean(c.job) && msg === c.messages.length - 1;
    const a = agentView(id, tool, live || Boolean(task));
    const model = modelName(a.model || c.model);
    const others = this.allAgents();
    const switcher = v_flex().id("agent-switcher").font_family(FONT).w(320).max_h(320).overflow_y_scrollbar().p(6)
      .rounded(10).border(1).border_color(t.border).bg(t.background);
    others.forEach((o, n) => switcher.child(h_flex().id("agent-pick-" + n).h(32).px(10).gap(8).rounded(6).items_center()
      .cursor_pointer().text_size(13).hover(s => s.bg(t.hover)).when(o.msg === msg && o.id === id, el => el.bg(t.selected))
      .on_click((_, cx) => this.openDrawer(o.msg, o.id, cx))
      .child(div().text_color(t.dim).child(svg("mods/chat/robot.svg").size(14).flex_none()))
      .child(div().flex_1().min_w(0).truncate().child(o.title))
      .child(div().text_color(t.dim).child(this.agentMark(o.state)))));
    const extras = [];
    if (others.length > 1) extras.push(Popover.new("pop-agent-switcher").open(this.menu === "agent-switcher").anchor("top_left")
      .on_open_change((open, cx) => { this.menu = open ? "agent-switcher" : this.menu === "agent-switcher" ? null : this.menu; cx.notify(); })
      .trigger(div().id("agent-switch").p(2).rounded(6).cursor_pointer().text_color(t.muted)
        .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Other subagents")
        .child(svg("mods/chat/chevron-down.svg").size(16)))
      .content(switcher));
    if (a.type) extras.push(div().flex_none().px(8).rounded(10).border(1).border_color(t.border)
      .text_size(12).text_color(t.muted).child(human(a.type)));
    const header = this.drawerHeader(t, {state: a.state, title: a.title, extras, task,
      meta: [STATE_LABEL[a.state], a.elapsed != null ? duration(a.elapsed) : null, model || null,
        a.tokens != null ? kilo(a.tokens) + " tokens" : null].filter(Boolean).join(" · ")});
    const content = v_flex().w_full().max_w(1080).self_center().gap(8).py(16);
    if (a.prompt) content.child(v_flex().w_full().mb(8).px(16).py(12).gap(4).rounded(12).border_1().border_color(t.border).bg(t.surface)
      .child(div().text_size(13).text_color(t.dim).child("Prompt"))
      .child(TextView.markdown("agent-prompt-" + id, a.prompt).font_family(FONT).raw_html(false).selectable(true)));
    this.body(content, a.log, "sub-" + id, a.state === "running");
    if (a.state === "running") content.child(h_flex().gap(8).items_center().text_size(13).text_color(t.dim)
      .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
      .child(div().child(a.activity && a.activity !== a.title ? a.activity : "Working…")));
    if (a.result) content.child(v_flex().w_full().mt(8).pl(14).gap(4).border_l(2).border_color(t.border)
      .child(div().text_size(13).text_color(t.dim).child("Result"))
      .child(TextView.markdown("agent-result-" + id, a.result.replace(/\n/g, "  \n")).font_family(FONT).raw_html(false).selectable(true)
        .on_link_click((url, cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); })));
    return this.drawerFrame(t, header, content);
  }
  // A command the agent left running: what it runs and the tail of its output file, kept fresh while it runs.
  commandDrawer(t, id, tool, task) {
    const input = tool.input || {}, command = String(input.command || "");
    const out = this.output, mono = monoFamily(settings().font_family);
    const header = this.drawerHeader(t, {state: task ? "running" : "finished", task,
      title: input.description || command.split("\n")[0] || "Background command",
      extras: [div().flex_none().px(8).rounded(10).border(1).border_color(t.border).text_size(12).text_color(t.muted)
        .child("Background command")],
      meta: [task ? "Running" : "Finished", out?.size ? kilo(out.size) + "B of output" : null].filter(Boolean).join(" · ")});
    const block = (key, text, label) => v_flex().w_full().gap(4)
      .child(div().text_size(13).text_color(t.dim).child(label))
      .child(div().id("drawer-" + key).relative().w_full().rounded(10).border_1().border_color(t.border).bg(t.chrome)
        .pl(14).pr(40).py(10).font_family(mono).font_weight(400).text_size(13).child(text)
        .child(div().id("drawer-copy-" + key).absolute().top(6).right(6).p(4).rounded(6).cursor_pointer().text_color(t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Copy")
          .on_click((_, cx) => { cx.stop_propagation(); cx.write_to_clipboard(text); })
          .child(svg("mods/chat/copy.svg").size(14))));
    const content = v_flex().w_full().max_w(1080).self_center().gap(16).pt(16);
    if (command) content.child(block("command", command, "Command"));
    const text = out?.text?.replace(/\n+$/, "");
    if (text) content.child(block("output", (out.size > text.length ? "…\n" : "") + text, "Output"));
    else content.child(div().text_size(13).text_color(t.dim)
      .child(!out ? "Loading output…" : out.path ? "No output yet." : "This command's output file isn't known."));
    // The last child, scrolled to so the drawer follows the output's tail.
    return this.drawerFrame(t, header, content, div().h(16));
  }
  // A `!` run as one of the agent's own command actions; the reply after it shows it first.
  shellAction(m) {
    const status = m.stopped ? "Stopped" : m.code ? "Exit code " + m.code : "";
    const output = [(m.stdout || "") + (m.stderr || ""), status].map(s => s.replace(/\n+$/, "")).filter(Boolean).join("\n");
    return {kind:"command", title:m.text, code:m.text, output, failed:Boolean(m.code), running:!("code" in m)};
  }
  reply(m, i) {
    const t = theme();
    const box = v_flex().w_full().max_w(1080).self_center().flex_none().gap(6).py(8);
    // Why the agent started a turn by itself.
    if (m.role === "event") return box.py(2).child(h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
      .child(svg("mods/chat/circle-check.svg").size(13).flex_none()).child(div().min_w(0).truncate().child(m.text)));
    if (m.role === "user" || m.role === "shell") {
      // A `!` run shows as typed.
      box.child(div().self_end().max_w(860).rounded(10).bg(t.hover).px(14).py(10).child(m.role === "shell" ? "!" + m.text : m.text));
      for (const f of m.files || []) box.child(div().self_end().text_size(11).text_color(t.dim).child(f));
      for (const f of m.images || []) box.child(h_flex().self_end().gap(5).items_center().text_size(11).text_color(t.dim)
        .child(svg("mods/chat/" + (imagePath(f) ? "image.svg" : "file.svg")).size(13).flex_none()).child(m.imageNames?.[(m.images || []).indexOf(f)] ?? f.split("/").pop()));
    } else {
      const live = this.chat.job && i === this.chat.messages.length - 1;
      const before = this.chat.messages[i - 1];
      this.body(box, m, String(i), live, i, before?.role === "shell" ? this.shellAction(before) : null);
    }
    const running = m.role === "assistant" && this.chat.job && !this.chat.approval && i === this.chat.messages.length - 1;
    // While a `!` run is still going, its own row shows the progress.
    const prev = this.chat.messages[i - 1];
    if (running && (m.status || !m.text) && !(prev?.role === "shell" && !("code" in prev))) {
      box.child(h_flex().gap(8).items_center().text_size(13).text_color(t.dim)
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().child(m.status || "Waiting for " + nameOf(this.agent) + "…")));
    }
    // Hover actions, in order: copy, fork, timestamp (the user's also gets rewind).
    const icon = (id, file, tip, fn) => div().id(id + i).p(4).rounded(6).cursor_pointer().text_color(t.dim)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_, cx) => fn(cx)).child(svg("mods/chat/" + file).size(16));
    const shell = m.role === "shell", user = m.role === "user" || shell;
    const when = m.at ? new Date(m.at) : null;
    const row = h_flex().items_center().gap(4).opacity(this.hovered === i ? 1 : 0);
    if (user) row.self_end();
    if (user || m.text) row.child(icon(user ? "copy-user-" : "copy-reply-", "copy.svg", user ? "Copy message" : "Copy reply",
      cx => cx.write_to_clipboard(shell ? "!" + m.text : m.text)));
    if (!shell) row.child(icon("fork-", "fork.svg", "Fork from here", () => newTab(this.space, this.cwd, {id:this.chat.id, index:i})));
    if (when) row.child(div().id("when-" + i).px(4).text_size(12).text_color(t.dim)
      .tooltip(clock(when, true)).child(clock(when)));
    if (user && !shell && !this.chat.job) row.child(icon("rewind-", "rewind.svg", "Rewind to here", cx => {
      this.edit = i; this.files = [...(m.files || [])]; this.images = [...(m.images || [])];
      this.names = Object.fromEntries((m.images || []).map((p, n) => [p, m.imageNames?.[n] ?? "Pasted image"]));
      this.input.set_value(m.text); this.input.focus(); cx.notify();
    }));
    box.id("msg-box-" + i).on_hover((h, cx) => {
      if (h) this.hovered = i; else if (this.hovered === i) this.hovered = null;
      cx.notify();
    });
    // Hold the actions back until the reply in flight has finished.
    if (m.role === "assistant" && this.chat.job && i === this.chat.messages.length - 1) return box;
    return box.child(row);
  }
  render(cx) {
    const t = theme(), c = this.chat;
    const root = v_flex().size_full().min_h(0).font_family(FONT).bg(t.background).text_color(t.foreground).text_size(14)
      .key_context("ChatComposer")
      .on_action("chat.complete", (_e, cx) => { this.complete(cx); cx.notify(); })
      .on_action("chat.cycleMode", (_e, cx) => this.cycleMode(cx))
      .on_action("chat.cutOrClose", (_e, cx) => this.cutOrClose(cx))
      .on_key_down((e,cx) => this.menuKey(e, cx))
      .on_drop((e,cx) => { this.images.push(...e.paths); cx.notify(); });
    const transcript = v_flex().id("chat-transcript").size_full().overflow_y_scrollbar()
      .track_scroll(this.scroll).px(24).py(12).gap(8)
      .on_scroll_wheel((e, cx) => {
        this.stopGlide();
        // Wheel up (content moves down) leaves following; getting back to the bottom is caught on the tick.
        if (e.delta.y > 0 && this.follow) {
          this.follow = false; this.tail = 0; this.stick = false;
          this.seen = this.chat?.rev;
          cx.notify();
        }
      });
    (c?.messages || []).forEach((m,i) => transcript.child(this.reply(m,i)));
    transcript.child(div().id("chat-end").h(1).flex_none());
    // Request the scroll while rendering so it targets the children just built,
    // not the previous frame's.
    if (this.stick) { this.stick = false; this.settled = true; this.scroll.scroll_to_item((c?.messages || []).length); }
    // ScrollHandle can't be set to an offset, so a glide reveals a 1px probe placed where
    // the viewport's leading edge should be: its top edge going up, its bottom edge going down.
    else if (this.glide) {
      const g = this.glide, at = g.dir < 0 ? g.y : g.y + this.scroll.viewport_size().height - 1;
      transcript.child(div().id("chat-scroll-probe").absolute().left(0).top(Math.max(0, at)).w(1).h(1));
      this.scroll.scroll_to_item((c?.messages || []).length + 1);
      if (!this.glideTask) this.glide = null;
    }
    if (this.hidden) transcript.opacity(0);
    root.child(div().relative().flex_1().min_h(0).child(transcript)
      .when(!this.follow && this.unread, el => el.child(div().absolute().bottom(12).left(0).right(0).flex().justify_center()
        .child(h_flex().id("new-replies").gap(6).px(12).py(6).items_center().rounded(16).border_1().border_color(t.border)
          .bg(t.raised).text_size(13).cursor_pointer().hover(s => s.bg(t.selected))
          .on_click((_, cx) => { this.followTail(); cx.notify(); })
          .child(svg("mods/chat/arrow-down.svg").size(14).flex_none())
          .child(div().child("New agent replies"))))));
    const shellMode = this.input.value().startsWith("!");
    const composer = v_flex().id("composer").relative().w_full().max_w(1080).p(10).gap(6).rounded(12).border_1()
      // The MCP panel above it takes its width.
      .on_size_change((size, cx) => {
        const width = Math.round(size.width / (settings().zoom || 1));
        if (width !== this.composerWidth) { this.composerWidth = width; cx.notify(); }
      })
      .border_color(shellMode ? t.ansi5 : t.border).bg(t.background)
      .when(this.composerFocused, el => el.shadow_sm()).when(!this.composerFocused, el => el.shadow_xs());
    // Menus and popovers float above the composer instead of pushing its content down.
    const floating = [], pops = {};
    if (this.error || c?.error) composer.child(div().text_color(t.foreground).child(this.error || c.error));
    if (c?.dirs?.length) composer.child(div().text_size(12).text_color(t.muted).truncate()
      .child("Also working in " + c.dirs.map(d => cwdLabel(d)).join(", ")));
    if (this.confirm) composer.child(h_flex().gap(6).child("Stop the current turn and switch chats?")
      .child(button("Cancel", cx => { this.confirm = null; cx.notify(); }))
      .child(button("Stop and switch", cx => this.resume(this.confirm, true, cx))));
    let approvalBox = null;
    if (c?.approval && !("allow" in c.approval)) {
      const a = c.approval, d = a.details || {};
      if (this.approvalToken !== a.token) { this.approvalToken = a.token; this.denyNote.set_value(""); if (a.name !== "AskUserQuestion") this.denyNote.focus(); }
      if (this.cardToken !== a.token) { this.cardToken = a.token; this.picked = {}; this.step = 0; for (const o of this.others) o.set_value(""); }
      const title = !a.name.includes("/") && a.name !== "applyPatchApproval" && a.name !== "execCommandApproval" ? a.name
        : /fileChange|applyPatch/.test(a.name) ? "file changes" : /permissions/.test(a.name) ? "extra permissions" : "command";
      const command = Array.isArray(d.command) ? d.command.join(" ") : (d.command ?? d.file_path ?? d.path ?? d.url ?? d.pattern);
      const body = command ?? (Object.keys(d).length ? JSON.stringify(d, null, 2) : "");
      const note = d.description ?? d.reason;
      const pill = (id, label, fn) => div().id(id).px(12).py(6).rounded(8).bg(t.raised).cursor_pointer().text_size(13)
        .hover(s => s.bg(t.selected)).on_click((_, cx) => fn(cx)).child(label);
      const primary = (id, label, fn, hint = "↵") => h_flex().id(id).px(12).py(6).gap(12).items_center().rounded(8).border(2).border_color(t.foreground)
        .cursor_pointer().text_size(13).hover(s => s.bg(t.raised)).on_click((_, cx) => fn(cx))
        .child(div().child(label)).when(Boolean(hint), el => el.child(div().px(6).rounded(4).bg(t.raised).text_color(t.muted).child(hint)));
      const card = () => v_flex().w_full().rounded(12).border_1().border_color(t.border).bg(t.hover).font_family(FONT).overflow_hidden();
      if (a.name === "ExitPlanMode") {
        const editing = Boolean(this.denyNote.value().trim());
        const keep = cx => this.decide(cx, false, {message: this.denyNote.value().trim()});
        approvalBox = card()
          .child(v_flex().p(14).gap(10)
            .child(h_flex().items_center().gap(10).text_size(14)
              .child(div().text_color(t.muted).child(svg("mods/chat/perm-plan.svg").size(16).flex_none()))
              .child(div().child("Plan")))
            .child(div().id("plan-body").max_h(360).overflow_y_scroll()
              .child(TextView.markdown("plan-" + a.token, String(d.plan ?? "")).font_family(FONT).raw_html(false).selectable(true)
                .on_link_click((url, cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); }))))
          .child(div().h(1).bg(t.border))
          .child(h_flex().px(14).py(8).gap(6).items_center()
            .child(Input.new(this.denyNote).flex_1().text_size(13))
            .child(editing
              ? primary("plan-keep", "Keep planning", keep)
              : div().id("plan-keep").px(10).py(6).cursor_pointer().text_size(13).text_color(t.muted)
                .hover(s => s.text_color(t.foreground)).on_click((_, cx) => keep(cx)).child("Keep planning"))
            .child(editing
              ? div().id("plan-approve").px(12).py(6).rounded(8).border(2).border_color(t.border).text_size(13).text_color(t.dim).child("Approve")
              : primary("plan-approve", "Approve", cx => this.decide(cx, true))));
      } else if (a.name === "AskUserQuestion") {
        const questions = d.questions || [];
        const ready = questions.every((q, i) => this.answerOf(q, i).length);
        // Questions are answered one at a time; Back/Next move between them.
        const step = Math.min(this.step, Math.max(questions.length - 1, 0));
        const last = step >= questions.length - 1;
        const stepDone = questions[step] ? this.answerOf(questions[step], step).length > 0 : true;
        const body = v_flex().p(14).gap(16);
        questions.forEach((q, i) => {
          if (i !== step) return;
          const picked = this.picked[i] || [];
          const options = v_flex().gap(6);
          for (const o of q.options || []) {
            const on = picked.includes(o.label);
            options.child(h_flex().id("ask-" + i + "-" + o.label).px(12).py(8).gap(10).items_start().rounded(8).border(1)
              .border_color(on ? t.foreground : t.border).bg(on ? t.selected : t.background).cursor_pointer()
              .hover(s => s.bg(t.raised))
              .on_click((_, cx) => {
                this.picked[i] = q.multiSelect ? (on ? picked.filter(l => l !== o.label) : [...picked, o.label]) : on ? [] : [o.label];
                if (!q.multiSelect && !on) this.otherInput(i).set_value("");
                cx.notify();
              })
              .child(div().mt(2).size(14).flex_none().rounded(q.multiSelect ? 3 : 7).border(1).border_color(on ? t.foreground : t.dim)
                .flex().items_center().justify_center().when(on, el => el.child(div().size(8).rounded(q.multiSelect ? 2 : 4).bg(t.foreground))))
              .child(v_flex().min_w(0).child(div().text_size(14).child(o.label))
                .when(Boolean(o.description), el => el.child(div().text_size(12).text_color(t.dim).child(o.description)))));
          }
          options.child(h_flex().px(12).py(6).rounded(8).border(1).border_color(t.border).bg(t.background)
            .child(Input.new(this.otherInput(i)).flex_1().text_size(13)));
          body.child(v_flex().gap(8)
            .when(Boolean(q.header), el => el.child(div().self_start().px(8).rounded(10).bg(t.raised).text_size(11).text_color(t.muted).child(q.header)))
            .child(div().text_size(14).child(q.question))
            .child(options));
        });
        approvalBox = card()
          .child(div().id("ask-body").max_h(420).overflow_y_scrollbar().child(body))
          .child(div().h(1).bg(t.border))
          .child(h_flex().px(14).py(8).gap(6).items_center()
            .child(div().id("ask-skip").px(10).py(6).cursor_pointer().text_size(13).text_color(t.muted)
              .hover(s => s.text_color(t.foreground)).on_click((_, cx) => this.decide(cx, false)).child("Skip  esc"))
            .child(div().flex_1())
            .when(questions.length > 1, el => el
              .child(div().id("ask-prev").px(10).py(6).text_size(13).text_color(step > 0 ? t.muted : t.dim)
                .when(step > 0, e => e.cursor_pointer().hover(s => s.text_color(t.foreground)).on_click((_, cx) => { this.step = step - 1; cx.notify(); }))
                .child("← Back  ⌥←"))
              .child(div().text_size(12).text_color(t.dim).child((step + 1) + " / " + questions.length)))
            .child(last
              ? h_flex().id("ask-send").px(12).py(6).rounded(8).border(2).border_color(ready ? t.foreground : t.border)
                .text_size(13).text_color(ready ? t.foreground : t.dim)
                .when(ready, el => el.cursor_pointer().hover(s => s.bg(t.raised)).on_click((_, cx) => this.sendAnswers(questions, cx)))
                .child("Send answers  ↵")
              : h_flex().id("ask-next").px(12).py(6).rounded(8).border(2).border_color(stepDone ? t.foreground : t.border)
                .text_size(13).text_color(stepDone ? t.foreground : t.dim)
                .when(stepDone, el => el.cursor_pointer().hover(s => s.bg(t.raised)).on_click((_, cx) => { this.step = step + 1; cx.notify(); }))
                .child("Next →  ↵")));
      } else approvalBox = v_flex().w_full().rounded(12).border_1().border_color(t.border).bg(t.hover).font_family(FONT).overflow_hidden()
        .child(v_flex().p(14).gap(10)
          .child(h_flex().justify_between().items_center()
            .child(h_flex().items_center().gap(10).text_size(14)
              .child(div().text_color(t.muted).child(svg("mods/chat/shield-question.svg").size(16).flex_none()))
              .child(div().child("Allow " + title + "?")))
            .child(div().id("approval-close").p(4).rounded(6).cursor_pointer().text_color(t.muted)
              .hover(s => s.bg(t.raised).text_color(t.foreground)).tooltip("Deny")
              .on_click((_, cx) => this.decide(cx, false)).child(svg("mods/chat/close.svg").size(16))))
          .when(Boolean(note), el => el.child(div().text_size(13).text_color(t.dim).child(note)))
          .when(Boolean(body), el => el.child(div().id("permission-detail").max_h(180).overflow_y_scroll()
            .font_family(settings().font_family).text_size(13).child(body))))
        .child(div().h(1).bg(t.border))
        .child(h_flex().px(14).py(8).gap(6).items_center()
          .child(Input.new(this.denyNote).flex_1().text_size(13))
          .child(div().id("approval-deny").px(10).py(6).cursor_pointer().text_size(13).text_color(t.muted)
            .hover(s => s.text_color(t.foreground)).on_click((_, cx) => this.decide(cx, false, {message: this.denyNote.value().trim()})).child("Deny"))
          .child(pill("approval-session", "Allow for this session", cx => this.decide(cx, true, {session: true})))
          .child(h_flex().id("approval-allow").px(12).py(6).gap(12).items_center().rounded(8).border(2).border_color(t.foreground)
            .cursor_pointer().text_size(13).hover(s => s.bg(t.raised)).on_click((_, cx) => this.decide(cx, true))
            .child(div().child("Allow"))
            .child(div().px(6).rounded(4).bg(t.raised).text_color(t.muted).child("↵"))));
    }
    if (this.menu === "model-picker") {
      const locked = Boolean(c?.messages.length);
      const agents = locked ? [this.agent] : this.agents;
      const pic = a => image(a === "claude" ? "mods/chat/claude-star.svg" : openaiIcon());
      const catalog = this.catalog[this.agent];
      const selectedModel = this.options.model || c?.model || catalog?.default;
      const query = this.modelSearch.value().toLowerCase();
      // A search spans every agent that can still be chosen; otherwise the rail's agent.
      const rows = (query ? agents : [this.agent]).flatMap(a =>
        Object.keys(this.catalog[a]?.models || {}).filter(m => m !== "default" && (!query || m.toLowerCase().includes(query) || a.includes(query))).map(m => ({a, m})));
      const picker = v_flex().id("model-picker-panel").font_family(FONT).w(340).bg(t.background).rounded(8).border(1).border_color(t.border).overflow_hidden();
      picker.child(
        h_flex().px(12).py(9).gap(8).items_center().border_b(1).border_color(t.border)
          .child(div().text_size(14).text_color(t.dim).child("⌕"))
          .child(Input.new(this.modelSearch).flex_1().text_size(14))
      );
      const rail = v_flex().p(6).gap(4).border_r(1).border_color(t.border).flex_none();
      for (const a of agents) rail.child(
        div().id("rail-" + a).size(36).rounded(8).flex().items_center().justify_center().cursor_pointer()
          .when(a === this.agent, el => el.bg(t.selected))
          .hover(s => s.bg(t.hover))
          .on_click((_, cx) => {
            if (a !== this.agent) { this.agent = a; this.options = {}; this.publish(); this.loadCatalog(cx); }
            cx.notify();
          })
          .child(pic(a).w(20).h(20))
      );
      const list = v_flex().id("model-list").flex_1().min_w(0).max_h(240).overflow_y_scrollbar();
      if (!catalog && !query) list.child(div().px(12).py(10).text_size(14).text_color(t.dim).child("Loading…"));
      for (const {a, m} of rows) {
        const sel = a === this.agent && selectedModel === m;
        list.child(
          h_flex().id("mpick-" + a + "-" + m).px(14).py(10).gap(10).cursor_pointer().items_center()
            .hover(s => s.bg(t.hover))
            .when(sel, el => el.bg(t.selected))
            .on_click((_, cx) => {
              if (a !== this.agent) { this.agent = a; this.publish(); }
              this.options = {...this.options, model: m};
              const efforts = this.catalog[a]?.models?.[m] || [];
              if (!efforts.includes(this.options.effort)) this.options.effort = null;
              cx.notify();
            })
            .when(Boolean(query), el => el.child(pic(a).w(16).h(16).flex_none()))
            .child(div().flex_1().text_size(14).child(m))
            .when(sel, el => el.child(div().text_size(13).text_color(t.foreground).child("✓")))
        );
      }
      if (!rows.length && (catalog || query)) list.child(div().px(12).py(10).text_size(14).text_color(t.dim).child("No models found"));
      picker.child(h_flex().items_start().child(rail).child(list));
      const effortList = catalog?.models?.[selectedModel] || [];
      if (effortList.length) {
        // A stepped track: one stop per effort, the thumb sits on the chosen one.
        const stops = [null, ...effortList];
        const at = Math.max(0, stops.indexOf(this.options.effort ?? null));
        const track = h_flex().relative().h(26).w(190).rounded(13).bg(t.raised).items_center();
        stops.forEach((e, i) => track.child(
          div().id("eff-" + (e || "def")).flex_1().h_full().flex().items_center().justify_center().cursor_pointer()
            .on_click((_, cx) => { this.options.effort = e; cx.notify(); })
            .child(i === at ? div().size(20).rounded(10).bg(t.foreground) : div().size(5).rounded(3).bg(t.dim))
        ));
        picker.child(h_flex().px(14).py(9).gap(14).items_center().border_t(1).border_color(t.border)
          .child(div().w(52).text_size(13).child(at ? shortEffort(stops[at]) : "Default"))
          .child(track));
      }
      pops.model = picker;
    } else if (this.menu === "permission") {
      const current = this.mode().key;
      const pop = v_flex().id("permission-menu").font_family(FONT).w(280).p(6).rounded(10).border(1).border_color(t.border).bg(t.background);
      for (const m of MODES) {
        const color = m.warn ? "#e5b73b" : t.foreground;
        pop.child(h_flex().id("perm-" + m.key).h(36).px(10).gap(12).rounded(6).items_center().cursor_pointer()
          .hover(s => s.bg(t.hover)).text_color(color).text_size(14)
          .on_click((_, cx) => this.select(m.key, cx))
          .child(div().size(8).flex_none().child(m.key === current ? div().size(8).rounded(4).bg(t.foreground) : div()))
          .child(svg("mods/chat/" + m.icon).size(18).flex_none())
          .child(div().child(m.label)));
      }
      pops.permission = pop;
    } else if (this.menu) {
      const list = v_flex().id("chat-options").font_family(FONT).bg(t.background).rounded(8).border(1).border_color(t.border).max_h(260).overflow_y_scrollbar();
      for (const [index, item] of this.choices().entries()) {
        const label = this.menu === "agent" ? nameOf(item) : this.menu === "commands" ? "/" + item : item;
        const description = this.menu === "commands" ? BUILTIN_COMMANDS[item] || this.catalog[this.agent]?.descriptions?.[item] : null;
        list.child(button(description ? v_flex().child(div().child(label))
            .child(div().text_size(11).text_color(t.dim).truncate().child(description)) : label,
          cx => this.select(item, cx), "option-" + (item.id || item))
          .when(index === (this.choice || 0), el => el.bg(t.hover)));
      }
      if (!this.choices().length) list.child(div().px(8).py(4).text_size(12).text_color(t.dim)
        .child(this.menu === "files" ? "No files match" : this.menu === "commands" ? "No commands match" : "Nothing to pick"));
      floating.push(list);
    }
    if (c?.context) {
      const {used, max, categories} = c.context;
      const green = "#2ea043";
      const row = (name, value, color) => h_flex().justify_between().child(div().text_color(color || t.foreground).child(name))
        .child(div().text_color(color || t.dim).child(value));
      const panel = v_flex().font_family(FONT).w(340).p(16).gap(6).rounded(10).border(1).border_color(t.border).bg(t.background).text_size(14);
      panel.child(h_flex().justify_between().items_center().child(div().text_size(16).child("Context"))
        .child(div().text_color(t.dim).child(kilo(used) + "/" + kilo(max))));
      panel.child(div().w_full().h(8).rounded(4).bg(t.border).overflow_hidden()
        .child(div().h(8).w(Math.max(2, Math.round(308 * Math.min(1, used / max)))).rounded(4).bg(green)));
      if (categories.length) {
        const free = categories.find(k => k.kind === "free"), buffer = categories.find(k => k.kind === "buffer");
        const used_ = categories.filter(k => k.kind === "used").sort((a, b) => b.tokens - a.tokens);
        const list = v_flex().gap(4).mt(6);
        for (const k of [free, buffer, ...used_]) if (k) list.child(row(k.name, percent(k.tokens, max)));
        panel.child(list);
        const deferred = categories.filter(k => k.kind === "deferred");
        if (deferred.length) {
          panel.child(div().h(1).bg(t.border).my(8));
          panel.child(div().text_size(13).text_color(t.dim).child("Loaded on demand. Not counted in the used total."));
          for (const k of deferred) panel.child(row(k.name, kilo(k.tokens), t.dim));
        }
      }
      pops.context = panel;
    }
    if (this.edit != null) composer.child(button("Editing message · Cancel", cx => {
      this.edit = null; this.walk = null; this.input.set_value(""); this.images = []; this.files = []; cx.notify();
    }));
    for (const group of [this.images,this.files]) group.forEach((s,i) =>
      composer.child(button((this.names[s] ?? s.split("/").pop()) + "  ×", cx => { group.splice(i,1); cx.notify(); }, "attachment-" + s)));
    if (shellMode) composer.child(h_flex().gap(6).items_center().text_size(12).text_color(t.ansi5)
      .child(svg("mods/chat/terminal.svg").size(13).flex_none()).child("Shell: runs here, then the agent sees the output"));
    const textarea = Textarea.new(this.input).font_family(FONT).w_full().min_h(40).text_size(14);
    // A textarea's placeholder is only text, so the Tab hint is drawn over it, after an invisible copy of the suggestion.
    const suggestion = this.promptSuggestion();
    composer.child(suggestion && this.placeholder === suggestion
      ? div().relative().w_full().child(textarea)
        .child(h_flex().absolute().top(0).left(0).right(0).items_center().gap(8).font_family(FONT).text_size(14)
          .child(div().min_w(0).truncate().text_color("#00000000").child(suggestion))
          .child(h_flex().flex_none().gap(4).px(5).py(1).items_center().rounded(4).border_1().border_color(t.border)
            .text_size(11).text_color(t.dim)
            .child(svg("mods/chat/tab.svg").size(11).flex_none()).child("Tab")))
      : textarea);
    // Subagents still running in the live turn (a background one has its launch result long before it finishes).
    const subagents = c?.job ? this.allAgents().filter(a => a.state === "running").length : 0;
    const background = c?.background?.length || 0;
    const controls = h_flex().items_center().gap(4);
    // Popups live in the host's overlay layer (Popover), above everything in the window,
    // pinned above their trigger. The open state is this.menu, so select() closes them.
    const popover = (key, trigger, content, anchor) => Popover.new("pop-" + key).open(this.menu === key).anchor(anchor)
      .on_open_change((open, cx) => {
        if (open) {
          this.menu = key; this.choice = 0;
          if (key === "model-picker") {
            this.modelSearch.set_value(""); this.modelSearch.focus();
            for (const a of this.agents) this.loadCatalog(cx, a);
          }
        } else if (this.menu === key) this.menu = null;
        cx.notify();
      })
      .trigger(trigger).content(content ?? div());
    const toggle = (label, menu) => button(label, cx => { this.menu = this.menu === menu ? null : menu; this.choice = 0; cx.notify(); });
    controls.child(div().id("attach").size(28).rounded(6).flex().items_center().justify_center().cursor_pointer()
      .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Attach file")
      .on_click((_, cx) => this.task(cx, async () => {
        this.images.push(...((await pickFiles({prompt:"Attach",multiple:true})) || []));
      }))
      .child(svg("mods/chat/plus.svg").size(18).flex_none()));
    const mode = this.mode();
    controls.child(popover("permission", h_flex().id("permission-trigger").h(28).px(6).gap(6).rounded(6).items_center().cursor_pointer()
      .text_color(mode.warn ? "#e5b73b" : t.muted).hover(s => s.bg(t.hover).text_color(mode.warn ? "#e5b73b" : t.foreground)).tooltip(mode.label)
      .when(this.menu === "permission", el => el.bg(t.hover))
      .child(svg("mods/chat/" + mode.icon).size(18).flex_none())
      .child(div().text_size(12).child(mode.label)), pops.permission, "bottom_left"))
      .child(div().flex_1());
    const catalog = this.catalog[this.agent];
    const selectedModel = this.options.model || c?.model || catalog?.default;
    const effortLabel = shortEffort(this.options.effort);
    controls.child(popover("model-picker",
      h_flex().id("model-trigger").gap(5).px(8).py(4).rounded(6).items_center()
        .border(1).border_color(t.border).cursor_pointer()
        .hover(s => s.bg(t.hover))
        .when(this.menu === "model-picker", el => el.bg(t.hover))
        .child(image(this.agent === "claude" ? "mods/chat/claude-star.svg" : openaiIcon()).w(14).h(14).flex_none())
        .child(div().text_size(12).text_color(t.foreground).child(selectedModel || "Model"))
        .when(effortLabel, el => el.child(div().text_size(11).text_color(t.dim).child(effortLabel)))
        .child(div().text_size(10).text_color(t.muted).child("⌄"))
    , pops.model, "bottom_right"));
    if (c?.context) {
      const fill = Math.min(1, c.context.used / c.context.max);
      controls.child(div().ml(8).child(HoverCard.new("context-hover").anchor("bottom_right").open_delay(150)
        .trigger(div().id("context-meter").h(28).flex().items_center().cursor_pointer()
          .child(div().w(44).h(6).rounded(3).bg(t.border).overflow_hidden()
            .child(div().h(6).w(Math.max(2, Math.round(44 * fill))).rounded(3).bg("#2ea043"))))
        .content(pops.context)));
    }
    // GitHub green once there is something to send (queued while a turn runs); a stop
    // square while a turn runs and nothing is typed; flat and inert otherwise.
    const ready = Boolean(this.input.value().trim() || this.images.length || this.files.length);
    const stopping = Boolean(c?.job) && !ready;
    controls.child(div().id("send").ml(c?.context ? 4 : 8).size(28).rounded(6).flex_none().flex().items_center().justify_center()
      .bg(ready ? "#2ea043" : t.raised).text_color(ready ? "#ffffff" : stopping ? t.foreground : t.dim)
      .tooltip(stopping ? "Stop" : c?.job ? "Queue" : "Send")
      .when(ready || stopping, el => el.cursor_pointer().hover(s => s.bg(ready ? "#3fb950" : t.hover))
        .on_click((_, cx) => stopping ? this.stop(cx) : this.submit(cx)))
      .child(svg("mods/chat/" + (stopping ? "stop" : "arrow-up") + ".svg").size(stopping ? 16 : 18).flex_none()));
    if (c?.queue.length) composer.child(div().text_size(12).text_color(t.dim).child(c.queue.length + " queued"));
    // Same 24px gutter and 1080px column as the transcript.
    if (floating.length) composer.child(v_flex().absolute().bottom("100%").left(0).right(0).pb(6).gap(6).children(floating));
    const folder = h_flex().items_center().justify_between().gap(12).px(4).text_size(12).text_color(t.dim)
      .child(h_flex().items_center().gap(6).min_w(0)
        .child(svg("mods/chat/folder.svg").size(14).flex_none())
        .child(div().min_w(0).truncate().child(cwdLabel(this.cwd)
          + (this.checkout ? " · " + this.checkout : "")))
        .when(Boolean(this.branch), el => el.child(h_flex().items_center().gap(6).ml(10).min_w(0)
          .child(svg("mods/chat/branch.svg").size(14).flex_none())
          .child(div().min_w(0).truncate().child(this.branch))
          .when(Boolean(this.pr), el => el.child(h_flex().id("pr-link").items_center().gap(4).flex_none().ml(4)
            .text_color("#58a6ff").cursor_pointer().hover(s => s.text_color("#79c0ff"))
            .tooltip("Open pull request #" + this.pr.number)
            .on_click((_, cx) => cx.open_url(this.pr.url))
            .child(svg("mods/chat/pr.svg").size(14).flex_none())
            .child(div().child("#" + this.pr.number)))))))
      .when(subagents > 0, el => el.child(h_flex().items_center().gap(6).flex_none()
        .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900))
        .child(div().child(subagents + (subagents === 1 ? " subagent" : " subagents") + " running"))))
      // What the agent left running past its turn. A click opens it in the drawer; with several, pick one first.
      .when(Boolean(background) && !subagents, el => el.child(this.backgroundIndicator(t, c.background)));
    root.child(h_flex().w_full().px(24).pb(14).justify_center()
      .child(v_flex().w_full().max_w(1080).gap(10).child(approvalBox || this.withMcpPanel(t, composer.child(controls))).child(folder)));
    const drawer = this.drawer && this.drawerView(t);
    if (this.drawer && !drawer) this.drawer = null;
    if (drawer) root.relative().child(drawer);
    this.syncCode(cx);
    return this.sessions ? root.relative().child(this.sessionsModal(t)) : root;
  }
}
