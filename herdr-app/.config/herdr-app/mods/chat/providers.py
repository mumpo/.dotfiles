"""Agent sessions over bidirectional transports, one process per chat across turns. All policy decisions come from
the agent or the user."""
import base64
import json
import re
import os
import queue
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

from history import claude_title, models, native_commands

ENV_MARK = "\0__HERDR_ENV__\0"
ENV_SKIP = {"PWD", "OLDPWD", "SHLVL", "_"}


@lru_cache(maxsize=None)
def shell_env(cwd):
    """The user's interactive login shell environment in cwd, as their terminal has it: a Dock-launched app only gets
    launchd's. Kept in memory (it holds secrets); empty when the shell fails, so the app's own environment stands."""
    shell = os.environ.get("SHELL") or "/bin/zsh"
    try:
        out = subprocess.run([shell, "-ilc", "printf '\\0__HERDR_ENV__\\0'; env -0"], cwd=cwd, stdin=subprocess.DEVNULL,
                             capture_output=True, timeout=10, start_new_session=True).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    _, mark, tail = out.decode(errors="replace").partition(ENV_MARK)
    pairs = (entry.partition("=") for entry in tail.split("\0") if "=" in entry) if mark else ()
    return {k: v for k, _, v in pairs if k not in ENV_SKIP}


@contextmanager
def transport(args, cwd, env=None):
    with tempfile.TemporaryFile() as errors:
        proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=errors, start_new_session=True, text=True,
                                env={**os.environ, **shell_env(cwd), **(env or {})})
        events = queue.Queue()

        def reader():
            try:
                for line in proc.stdout:
                    if line.strip():
                        events.put(json.loads(line))
            except Exception as exc:
                events.put(exc)
            finally:
                events.put(None)

        threading.Thread(target=reader, daemon=True).start()

        def send(obj):
            proc.stdin.write(json.dumps(obj) + "\n")
            proc.stdin.flush()

        def incoming(alive, cancel=None, tick=False):
            while alive():
                try:
                    event = events.get(timeout=.15)
                except queue.Empty:
                    if tick:
                        yield None
                    continue
                if isinstance(event, Exception):
                    raise event
                if event is None:
                    errors.seek(0)
                    raise RuntimeError(errors.read().decode(errors="replace")[-2000:] or "Agent disconnected.")
                yield event
            if cancel:
                try:
                    cancel()
                    deadline = time.monotonic() + 1
                    while time.monotonic() < deadline:
                        event = events.get(timeout=max(.01, deadline - time.monotonic()))
                        if not event or (isinstance(event, dict) and
                                         (event.get("type") == "result" or event.get("method") == "turn/completed")):
                            break
                except (BrokenPipeError, OSError, queue.Empty):
                    pass
            raise InterruptedError()

        try:
            yield send, incoming
        finally:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            except ProcessLookupError:
                pass
            proc.stdin.close()
            proc.stdout.close()


def describe(path):
    """`description` from a SKILL.md / command file's frontmatter, folded to one line."""
    try:
        head = Path(path).read_text(errors="replace")[:4000]
    except OSError:
        return ""
    match = re.match(r"---\s*\n(.*?)\n---", head, re.S)
    if not match:
        return ""
    lines = match.group(1).splitlines()
    for i, line in enumerate(lines):
        if line.startswith("description:"):
            value = line.split(":", 1)[1].strip()
            if value[:1] in ">|":
                value = ""
                for rest in lines[i + 1:]:
                    if not rest.startswith((" ", "\t")):
                        break
                    value += " " + rest.strip()
            return " ".join(value.strip().strip("\"'").split())
    return ""


def claude_default_mode(cwd):
    # permissions.defaultMode from Claude's settings; project and local files override the user one.
    mode = None
    for path in (Path.home()/".claude"/"settings.json", Path(cwd)/".claude"/"settings.json", Path(cwd)/".claude"/"settings.local.json"):
        try:
            mode = json.loads(path.read_text()).get("permissions", {}).get("defaultMode") or mode
        except (OSError, ValueError, AttributeError):
            pass
    return next((key for key, value in CLAUDE_MODES.items() if value == mode), None)


def catalog(agent, cwd):
    native = native_commands(agent, cwd)
    commands = set(native)
    descriptions = {name: d for name, path in native.items() if (d := describe(path))}
    if agent == "claude":
        req = {"type":"control_request", "request_id":"catalog", "request":{"subtype":"initialize"}}
        result = subprocess.run(["claude","-p","--verbose","--input-format","stream-json",
                                 "--output-format","stream-json"], cwd=cwd, input=json.dumps(req)+"\n",
                                capture_output=True, text=True, timeout=15)
        for line in result.stdout.splitlines():
            event = json.loads(line)
            if event.get("type") == "control_response":
                data = event["response"].get("response", {})
                commands.update(c["name"] for c in data.get("commands", []))
                descriptions.update({c["name"]: " ".join(c["description"].split()) for c in data.get("commands", []) if c.get("description")})
                choices = {m["value"]:m.get("supportedEffortLevels", []) for m in data.get("models", [])}
                return {"models":choices, "commands":sorted(commands), "descriptions":descriptions, "default":"default",
                        "permission":claude_default_mode(cwd)}
        raise RuntimeError(result.stderr.strip() or "Claude model list unavailable.")
    choices = models()
    if not choices:
        deadline = time.monotonic() + 10
        with transport(["codex","app-server","--stdio"], cwd) as (send,incoming):
            send({"id":1, "method":"initialize", "params":{"clientInfo":{"name":"herdr_chat","version":"1"}}})
            for event in incoming(lambda: time.monotonic() < deadline):
                if event.get("error"):
                    raise RuntimeError(event["error"]["message"])
                if event.get("id") == 1:
                    send({"method":"initialized"})
                    send({"id":2, "method":"model/list", "params":{}})
                elif event.get("id") == 2:
                    items = event["result"]["data"]
                    choices = {m["model"]:[v["reasoningEffort"] for v in m["supportedReasoningEfforts"]] for m in items}
                    break
    return {"models":choices, "commands":sorted(commands), "descriptions":descriptions, "default":next(iter(choices), None)}


COMPACT = re.compile(r"/compact(\s|$)")
PLAN_NOTE = "Plan mode: investigate the project and propose a plan. Do not change any files."


def shell_context(m):
    text = f"<bash-input>{m['text']}</bash-input>\n<bash-stdout>{m.get('stdout', '')}</bash-stdout>" \
           f"<bash-stderr>{m.get('stderr', '')}</bash-stderr>"
    return text + (f"\n<bash-exit-code>{m['code']}</bash-exit-code>" if m.get("code") else "")


IMAGE_TYPES = {".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".gif":"image/gif", ".webp":"image/webp"}


def native_type(path, documents=True):
    """The media type an agent takes as its own content block: images, and PDFs where `documents`."""
    suffix = Path(path).suffix.lower()
    return IMAGE_TYPES.get(suffix) or ("application/pdf" if documents and suffix == ".pdf" else None)


def prompt(chat, native_fork=False, plan_note=False, documents=False):
    """The turn's text and the attachments sent as content blocks; the rest are named by path for the agent's tools."""
    message = chat["messages"][-2]
    # A `!` run reaches the agent the way Claude Code passes it.
    text = shell_context(message) if message["role"] == "shell" else message["text"]
    if plan_note:
        text += "\n\n" + PLAN_NOTE
    if message.get("files"):
        text += "\n\nReferenced project files:\n" + "\n".join(message["files"])
    if message.get("fileContents"):
        text += "\n\nAttached file contents:\n" + json.dumps(message["fileContents"], ensure_ascii=False)
    labels = message.get("imageNames") or []
    native, elsewhere = [], []
    for i, path in enumerate(message.get("images", [])):
        label = labels[i] if i < len(labels) else Path(path).name
        if native_type(path, documents):
            native.append(path)
        elif label not in message.get("fileContents", {}):
            elsewhere.append(f"{label}: {path}")
    if elsewhere:
        text += "\n\nAttached files (read them from these paths):\n" + "\n".join(elsewhere)
    # A fork or edit starts a new native session at this exact message boundary.
    earlier = chat["messages"][:-2]
    if not chat["native"] and not native_fork and earlier:
        context = [{k: v for k, v in m.items() if k in ("role", "text", "files", "fileContents", "images", "tools",
                                                        "stdout", "stderr", "code")}
                   for m in earlier]
        text = "Conversation so far:\n" + json.dumps(context, ensure_ascii=False) + "\n\n" + text
    return text, native


# Permission modes from the chat UI, per agent. Other values pass through unchanged.
CLAUDE_MODES = {"ask":"default", "edits":"acceptEdits", "auto":"auto", "full":"bypassPermissions", "plan":"plan"}
# Codex has no plan sandbox of its own: plan is read-only, and its native plan mode is a separate collaborationMode.
CODEX_MODES = {"ask":("read-only","on-request"), "edits":("workspace-write","on-request"),
               "auto":("workspace-write","on-request"), "full":("danger-full-access","never"),
               "plan":("read-only","on-request")}


def user_message(text, options):
    return dict(role="user", text=text, files=[], images=[], at=int(time.time() * 1000), options=options)


def answer_lists(answers):
    """{question: [labels]} from the UI's answers, whatever shape they arrive in."""
    return {q: [str(v) for v in (a if isinstance(a, list) else [a]) if str(v)] for q, a in (answers or {}).items()}


# turn/start takes the sandbox as a policy object; thread/start as a mode name.
CODEX_SANDBOX_POLICIES = {"read-only":"readOnly", "workspace-write":"workspaceWrite", "danger-full-access":"dangerFullAccess"}


def codex_overrides(opts):
    """Per-turn settings for turn/start; they stay for the turns after it."""
    found = {}
    if opts.get("model"):
        found["model"] = opts["model"]
    if opts.get("effort"):
        found["effort"] = opts["effort"]
    if opts.get("permission"):
        sandbox, policy = CODEX_MODES.get(opts["permission"], (opts["permission"], "on-request"))
        found.update(sandboxPolicy={"type":CODEX_SANDBOX_POLICIES.get(sandbox, sandbox)}, approvalPolicy=policy)
    return found


def codex_session(chat, port):
    """One Codex app-server serving the chat across turns, each turn carrying the chat's current options. It ends
    when the chat lets it go, when idle for long enough, or with "respawn" when an option goes back to the default
    (a turn can't unset one). The thread starts with the first turn: a process started for the MCP panel has none."""
    applied = {}
    state = dict(sid=None, ready=False, starting=False, turn=None, running=False, forked=False, plan=None,
                 plan_text="", last_text="", mode=None, asked=None, resumed=False)
    requests = iter(range(10, 1 << 20))
    mcp = McpPanel(port)
    # The servers' config and where each one is defined, from the last list.
    mcp_config = dict(servers={}, files={})

    with transport(["codex", "app-server", "--stdio"], chat["cwd"]) as (send, incoming):
        def request(i, method, params):
            send(dict(id=i, method=method, params=params))

        # Native plan mode (collaborationMode) is an experimental field, and any turn may be a plan turn.
        request(1, "initialize", {"clientInfo":{"name":"herdr_chat","title":"Herdr Chat","version":"1"},
                                  "capabilities":{"experimentalApi":True}})

        def begin(chat):
            opts = chat["options"]
            message = chat["messages"][-2]
            if message["role"] == "user" and COMPACT.match(message["text"]):
                # Codex compacts through its own request, which runs as a turn of its own; it takes no instructions.
                state.update(running=True, turn=None, plan=None, plan_text="", last_text="", asked=state["mode"])
                request(next(requests), "thread/compact/start", {"threadId":state["sid"]})
                return
            plan = opts.get("permission") == "plan"
            # Native plan mode needs a model for its settings; without one, plan is read-only plus a note in the prompt.
            plan_model = (opts.get("model") or next(iter(models()), None)) if plan else None
            text, images = prompt(chat, state["forked"], plan and not plan_model)
            state["forked"] = False
            content = [{"type":"text", "text":text, "text_elements":[]}]
            content.extend({"type":"localImage", "path":path} for path in images)
            name = text.split(maxsplit=1)[0].removeprefix("/") if text.startswith("/") else None
            if name:
                skill = native_commands("codex", chat["cwd"]).get(name)
                if skill:
                    content.append({"type":"skill", "name":name, "path":skill})
            overrides = codex_overrides(opts)
            applied.clear()
            applied.update(overrides)
            params = dict(overrides, threadId=state["sid"], input=content)
            # A thread keeps the collaboration mode of its last turn, so leaving plan (or resuming a thread whose mode
            # is unknown) must say "default" outright; omitting the field would stay in plan.
            mode_model = plan_model if plan else (opts.get("model") or next(iter(models()), None))
            if plan_model or (state["mode"] != "default" and mode_model):
                params["collaborationMode"] = {"mode":"plan" if plan_model else "default", "settings":{
                    "model":mode_model, "reasoning_effort":opts.get("effort"), "developer_instructions":None}}
            # Only a turn Codex starts confirms the mode, so a failed turn/start is retried with it again.
            state["asked"] = "plan" if plan_model else ("default" if "collaborationMode" in params else state["mode"])
            state.update(running=True, turn=None, plan=(plan, plan_model), plan_text="", last_text="")
            request(next(requests), "turn/start", params)

        def start_thread(chat):
            """Starts, resumes or forks the chat's thread, as the chat stands now."""
            opts = chat["options"]
            previous = chat["messages"][-3] if len(chat["messages"]) >= 3 else {}
            checkpoint = previous.get("checkpoint") if not chat["native"] else None
            applied.clear()
            applied.update(codex_overrides(opts))
            state.update(starting=True, forked=bool(checkpoint), resumed=bool(chat["native"] or checkpoint))
            config = {"cwd":chat["cwd"]}
            if opts.get("model"):
                config["model"] = opts["model"]
            if opts.get("permission"):
                sandbox, policy = CODEX_MODES.get(opts["permission"], (opts["permission"], "on-request"))
                config.update(sandbox=sandbox, approvalPolicy=policy)
            if chat["native"]:
                config["threadId"] = chat["native"]
            method = "thread/resume" if chat["native"] else "thread/start"
            if checkpoint:
                method = "thread/fork"
                config.update(threadId=checkpoint["session"], lastTurnId=checkpoint["turn"])
            request(2, method, config)

        def mcp_request(op, name, method, params=None):
            message = dict(id=mcp.track(op, name), method=method)
            if params is not None:
                message["params"] = params
            send(message)

        def mcp_list(name=None):
            # The config first: it has the servers turned off, which the status list leaves out.
            mcp_request("config", name, "config/read", {"cwd":chat["cwd"]})

        def mcp_housekeeping():
            for r in mcp.requests():
                name = r.get("name")
                if r["op"] == "toggle":
                    if name not in mcp_config["files"]:
                        mcp.failed("toggle", name, name + " isn't in a Codex config file.")
                        continue
                    mcp_request("toggle", name, "config/value/write", {
                        "keyPath":"mcp_servers.%s.enabled" % name, "value":r["enabled"], "mergeStrategy":"replace",
                        "filePath":mcp_config["files"][name][1]})
                elif r["op"] == "reconnect":
                    mcp_request("reload", name, "config/mcpServer/reload")
                elif r["op"] == "auth":
                    mcp_request("auth", name, "mcpServer/oauth/login", {"name":name, "threadId":state["sid"]})
                else:
                    mcp_list()
            if mcp.due():
                mcp_list()

        def mcp_reply(event, op, name):
            if "error" in event:
                mcp.failed(op, name, event["error"].get("message"))
                return
            result = event.get("result") or {}
            if op == "config":
                mcp_config["servers"], mcp_config["files"] = codex_config(result)
                mcp_request("list", name, "mcpServerStatus/list",
                            {"detail":"toolsAndAuthOnly", "limit":200, "threadId":state["sid"]})
            elif op == "list":
                mcp.listed(codex_servers(result.get("data") or [], mcp_config["servers"], mcp_config["files"]), name)
            elif op == "toggle":
                mcp_request("reload", name, "config/mcpServer/reload")
            elif op == "auth" and result.get("authorizationUrl"):
                mcp.signing_in(name, result["authorizationUrl"])
            else:
                mcp_list(name)

        def housekeeping():
            if state["ready"]:
                mcp_housekeeping()
            if port.interrupted() and state["running"] and state["turn"]:
                request(4, "turn/interrupt", {"threadId":state["sid"], "turnId":state["turn"]})
            chat = None if state["running"] else port.pending()
            if chat and chat["agent"] != "codex":
                return "respawn"
            if chat and state["ready"] and not state["starting"]:
                start_thread(chat)
            if state["sid"] and chat:
                if set(applied) - set(codex_overrides(chat["options"])):
                    return "respawn"
                chat = port.claim(chat)
                if chat:
                    begin(chat)
            return "idle" if port.idle(state["running"] or mcp.waiting()) else None

        def cancel():
            if state["sid"] and state["turn"]:
                request(4, "turn/interrupt", {"threadId":state["sid"], "turnId":state["turn"]})

        def turn_over(error=None):
            state.update(running=False, turn=None)
            if error:
                port.update("error", error)
            if port.turn is not None:
                port.end_turn()
            return housekeeping()

        def handle(event):
            i, method, data = event.get("id"), event.get("method", ""), event.get("params", {})
            if i in mcp.pending and not method:
                mcp_reply(event, *mcp.take(i))
            elif method == "mcpServer/oauthLogin/completed":
                if mcp.auth and mcp.auth["name"] == data.get("name"):
                    mcp.auth = None
                    if not data.get("success"):
                        mcp.failed("auth", data.get("name"), data.get("error") or "Sign-in failed")
                mcp_list()
            elif i is not None and not method:
                if "error" in event:
                    message = event["error"].get("message", "Codex request failed")
                    if i in (1, 2):
                        raise RuntimeError(message)
                    if i != 4 and state["running"]:
                        return turn_over(message)
                elif i == 1:
                    send({"method":"initialized"})
                    state["ready"] = True
                    # A chat with a thread resumes it at once (the MCP list then shows its live connections).
                    current = port.read()
                    if current["native"]:
                        start_thread(current)
                    return housekeeping()
                elif i == 2:
                    state["sid"] = event["result"]["thread"]["id"]
                    # A new thread starts in default; a resumed or forked one may have been left in plan.
                    state["mode"] = None if state["resumed"] else "default"
                    port.update("native", state["sid"])
                    if event["result"].get("model"):
                        port.update("model", event["result"]["model"])
                    return housekeeping()
            elif i is not None:
                if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                    answer = verdict(port.ask(method, data))
                    decision = ("acceptForSession" if answer["session"] else "accept") if answer["allow"] else "decline"
                    send({"id":i, "result":{"decision":decision}})
                elif method in ("applyPatchApproval", "execCommandApproval"):
                    answer = verdict(port.ask(method, data))
                    decision = ("approved_for_session" if answer["session"] else "approved") if answer["allow"] \
                        else {"denied":{"rejection":answer["message"] or "Declined in Herdr"}}
                    send({"id":i, "result":{"decision":decision}})
                elif method == "item/permissions/requestApproval":
                    answer = verdict(port.ask(method, data))
                    send({"id":i, "result":{"scope":"session" if answer["session"] else "turn",
                                            "permissions":data["permissions"] if answer["allow"] else {}}})
                elif method == "item/tool/requestUserInput":
                    questions = [dict(q, multiSelect=False) for q in data.get("questions", [])]
                    answer = verdict(port.ask("AskUserQuestion", {"questions":questions}))
                    given = answer_lists(answer["answers"]) if answer["allow"] else {}
                    send({"id":i, "result":{"answers":{q["id"]:{"answers":given.get(q["question"], [])} for q in questions}}})
                else:
                    send({"id":i, "error":{"code":-32601, "message":"Unsupported Herdr client request: " + method}})
            elif method == "thread/tokenUsage/updated":
                usage = data.get("tokenUsage", {})
                if usage.get("modelContextWindow"):
                    port.update("context", dict(used=usage["last"]["totalTokens"], max=usage["modelContextWindow"], categories=[]))
            elif method == "turn/started":
                state["turn"] = data["turn"]["id"]
                state["mode"] = state["asked"]
                port.update("status", "Thinking…")
            elif method == "item/agentMessage/delta":
                port.update("delta", data["delta"])
            elif method in ("item/started", "item/completed"):
                item = data["item"]
                if item["type"] == "agentMessage":
                    if method == "item/started":
                        port.update("paragraph", "")
                    elif item.get("text"):
                        state["last_text"] = item["text"]
                        port.update("final_text", item["text"])
                elif item["type"] == "contextCompaction":
                    if method == "item/started":
                        port.update("status", "Compacting…")
                    port.update("tool", (item["id"], {"type":"contextCompaction"}))
                elif item["type"] == "reasoning":
                    if method == "item/started":
                        port.update("status", "Thinking…")
                elif item["type"] == "plan":
                    if method == "item/completed":
                        text = item.get("text") or ""
                        if state["plan"] and all(state["plan"]):
                            state["plan_text"] = text
                        elif text.strip():
                            # Not asked to plan: show it rather than drop it, and don't offer an approval for it.
                            state["last_text"] = text
                            port.update("final_text", text)
                elif item["type"] in ("commandExecution","fileChange","mcpToolCall","webSearch","dynamicToolCall"):
                    if method == "item/started":
                        label = item.get("command") or item["type"]
                        port.update("status", "Running " + " ".join(str(label).split())[:80] + "…")
                    port.update("tool", (item["id"], item))
            elif method == "turn/completed":
                turn = data["turn"]
                port.update("checkpoint", turn["id"])
                if turn.get("error"):
                    return turn_over(turn["error"]["message"])
                plan, plan_model = state["plan"] or (False, None)
                proposal = state["plan_text"] or (state["last_text"] if plan and not plan_model else "")
                if plan and proposal.strip() and port.current():
                    turn_opts = port.read()["options"]
                    answer = verdict(port.ask("ExitPlanMode", {"plan":proposal}))
                    # The next turn goes through the queue: approving leaves plan mode, feedback stays in it.
                    if answer["allow"]:
                        port.update("plan", proposal)
                        port.update("enqueue", user_message("Go ahead with the plan.",
                                                            dict(turn_opts, permission=turn_opts.get("prePlan") or "ask")))
                    else:
                        port.update("dismissedPlan", proposal)
                        if answer["message"]:
                            port.update("enqueue", user_message(answer["message"], dict(turn_opts)))
                return turn_over()
            return None

        return serve(port, incoming, cancel, handle, housekeeping)


def verdict(answer):
    """What the user decided: allow, for the rest of the session, or a message when denying."""
    if not isinstance(answer, dict):
        answer = dict(allow=bool(answer))
    return dict(allow=bool(answer.get("allow")), session=bool(answer.get("session")), message=answer.get("message") or "",
                answers=answer.get("answers"), updatedInput=answer.get("updatedInput"))


WORKTREE_MOVES = (re.compile("Created worktree at \u201c([^\u201d]+)\u201d"),
                  re.compile("Session is now back in \u201c([^\u201d]+)\u201d"))


def worktree_cwd(content):
    """The folder the session moved to, when a tool result says EnterWorktree/ExitWorktree ran."""
    if isinstance(content, list):
        content = " ".join(c.get("text", "") for c in content if isinstance(c, dict))
    if not isinstance(content, str):
        return None
    for pattern in WORKTREE_MOVES:
        found = pattern.search(content)
        if found:
            return found.group(1)
    return None


def folder_of(base, path):
    """`path` (relative to `base`, `~` expanded) when it is an existing folder, else None: a tool's input or output
    can name a path that isn't real on this machine (a sandbox's `/r/w`), and a chat must never move there."""
    if not path:
        return None
    full = os.path.realpath(os.path.join(base, os.path.expanduser(path)))
    return full if os.path.isdir(full) else None


def agent_info(event):
    """What a task_* event says about a subagent, keyed for the chat's Agent tool record."""
    usage = event.get("usage") or {}
    now = int(time.time() * 1000)
    info = {"task": event.get("task_id")}
    if usage.get("total_tokens") is not None:
        info["tokens"] = usage["total_tokens"]
    if usage.get("duration_ms") is not None:
        info["elapsed"] = usage["duration_ms"]
    subtype = event["subtype"]
    if subtype == "task_started":
        info.update(started=now, background=bool(event.get("is_backgrounded")),
                    description=event.get("description") or "", type=event.get("subagent_type") or "",
                    prompt=event.get("prompt") or "", status="running")
    elif subtype == "task_progress":
        info["activity"] = event.get("description") or ""
    else:
        info.update(status=event.get("status") or "completed", ended=now)
        report = (event.get("handback_report") or {}).get("text")
        if report:
            info["report"] = report
    return info


TITLE_EVERY = 4

# While a sign-in waits or a server is connecting, the session looks at the servers this often (s); a sign-in nobody
# finished is given up after AUTH_LIMIT.
MCP_POLL = 2
AUTH_LIMIT = 300
MCP_STATUSES = ("connected", "pending", "needs-auth", "failed", "disabled")


class McpPanel:
    """The MCP panel's requests as one agent session serves them: what is in flight, and what the chat is told."""

    def __init__(self, port):
        self.port = port
        # Server name ("" for the whole list) -> the op the panel is waiting on.
        self.busy = {}
        # The sign-in in progress: {name, url, token, started, reconnect}.
        self.auth = None
        self.servers = None
        self.listing = False
        self.polled = 0
        # Request id -> (op, server name), for the replies.
        self.pending = {}
        self.ids = iter(range(1 << 20, 1 << 30))

    def track(self, op, name=None):
        ident = next(self.ids)
        self.pending[ident] = (op, name)
        if op == "list":
            self.listing = True
        return ident

    def take(self, ident):
        return self.pending.pop(ident, (None, None))

    def report(self, **extra):
        auth = self.auth and {k: self.auth[k] for k in ("name", "url", "token")}
        self.port.update("mcp", dict(busy=dict(self.busy), auth=auth, **extra))

    def requests(self):
        found = self.port.mcp_requests()
        for r in found:
            self.busy[r.get("name") or ""] = r["op"]
        if found:
            self.report(error="")
        return found

    def listed(self, servers, name=None):
        self.servers, self.listing = servers, False
        self.busy.pop(name or "", None)
        if self.auth and any(s["name"] == self.auth["name"] and s["status"] == "connected" for s in servers):
            self.auth = None
        self.report(servers=servers, at=int(time.time() * 1000))

    def failed(self, op, name, message):
        if op == "list":
            self.listing = False
        self.busy.pop(name or "", None)
        if self.auth and self.auth["name"] == name:
            self.auth = None
        self.report(error=message or "MCP request failed")

    def signing_in(self, name, url, reconnect=False):
        self.busy.pop(name, None)
        self.auth = dict(name=name, url=url, token=str(uuid.uuid4()), started=time.monotonic(), reconnect=reconnect)
        self.polled = time.monotonic()
        self.report()

    def due(self):
        """Whether to look at the servers again: a sign-in is waiting, or a server is still connecting."""
        if self.auth and time.monotonic() - self.auth["started"] > AUTH_LIMIT:
            self.auth = None
            self.report()
        waiting = self.auth or any(s["status"] == "pending" for s in self.servers or ())
        if waiting and not self.listing and time.monotonic() - self.polled > MCP_POLL:
            self.polled = time.monotonic()
            return True
        return False

    def waiting(self):
        """Whether the process must stay up for the panel: an answer or a sign-in is still to come."""
        return bool(self.busy or self.auth)


def by_name(servers):
    return sorted(servers, key=lambda s: s["name"].lower())


def claude_servers(reply):
    """The panel's server rows from Claude's mcp_status."""
    servers = []
    for s in reply.get("mcpServers") or []:
        kind = (s.get("config") or {}).get("type") or s.get("transport") or ""
        status = s.get("status") if s.get("status") in MCP_STATUSES else "pending"
        oauth = kind in ("http", "sse", "claudeai-proxy")
        servers.append(dict(name=s["name"], status=status, tools=len(s.get("tools") or []), toggle=True,
                            auth="signin" if status == "needs-auth" else "reauth" if oauth and status != "disabled" else None,
                            source=s.get("scope") or "", error=s.get("error") or ""))
    return by_name(servers)


def codex_config(result):
    """{name: config} of Codex's MCP servers as configured for the folder, and {name: (scope, the file defining it)}."""
    servers = (result.get("config") or {}).get("mcp_servers") or {}
    files = {}
    for key, origin in (result.get("origins") or {}).items():
        parts = key.split(".")
        if parts[0] != "mcp_servers" or len(parts) < 3 or parts[1] in files:
            continue
        source = (origin or {}).get("name") or {}
        if source.get("type") == "user" and source.get("file"):
            files[parts[1]] = ("user", source["file"])
        elif source.get("type") == "project" and source.get("dotCodexFolder"):
            files[parts[1]] = ("project", os.path.join(source["dotCodexFolder"], "config.toml"))
    return servers, files


CODEX_STATUS = {"connected":"connected", "starting":"pending", "authenticationRequired":"needs-auth", "failed":"failed",
                "cancelled":"failed", "disabled":"disabled"}


def codex_servers(data, config, files):
    """The panel's server rows from mcpServerStatus/list (enabled servers only) and the config (the disabled ones).
    A server outside the config files (Codex's own codex_apps) can't be turned off here."""
    servers, seen = [], set()
    for s in data:
        seen.add(s["name"])
        auth = s.get("authStatus")
        status = CODEX_STATUS.get(s.get("runtimeStatus")) or (
            "failed" if s.get("toolsError") else "needs-auth" if auth == "notLoggedIn" else "connected")
        if (config.get(s["name"]) or {}).get("enabled") is False:
            status = "disabled"
        servers.append(dict(name=s["name"], status=status, tools=len(s.get("tools") or {}), toggle=s["name"] in files,
                            auth="signin" if auth == "notLoggedIn" or status == "needs-auth" else "reauth" if auth == "oAuth" else None,
                            source=files.get(s["name"], ("built-in",))[0], error=s.get("toolsError") or ""))
    for name, conf in config.items():
        if name not in seen and (conf or {}).get("enabled") is False:
            servers.append(dict(name=name, status="disabled", tools=0, toggle=name in files, auth=None,
                                source=files.get(name, ("user",))[0], error=""))
    return by_name(servers)


def title_brief(chat):
    """What a chat's title is made from: the user's first message, which usually frames the work, and the latest
    ones, which say where it went. Each is cut short: the title only needs the gist."""
    asks = [" ".join(m["text"].split())[:300] for m in chat["messages"] if m.get("role") == "user" and m.get("text")]
    asks = asks[:1] + asks[1:][-2 * TITLE_EVERY:]
    return "\n".join("User: " + ask for ask in asks)


def claude_args(chat):
    """How to start Claude for this chat: its options, and the session to resume, or to fork at a checkpoint."""
    opts = chat["options"]
    args = ["claude", "-p", "--verbose", "--input-format","stream-json","--output-format","stream-json",
            "--include-partial-messages", "--permission-prompt-tool", "stdio", "--prompt-suggestions"]
    for key, flag in (("model","--model"), ("effort","--effort"), ("permission","--permission-mode")):
        if opts.get(key):
            args.extend([flag, CLAUDE_MODES.get(opts[key], opts[key]) if key == "permission" else opts[key]])
    for folder in chat.get("dirs") or []:
        args.extend(["--add-dir", folder])
    previous = chat["messages"][-3] if len(chat["messages"]) >= 3 else {}
    checkpoint = previous.get("checkpoint") if not chat["native"] else None
    if chat["native"]:
        args.extend(["--resume", chat["native"]])
    elif checkpoint:
        args.extend(["--resume", checkpoint["session"], "--fork-session", "--resume-session-at", checkpoint["turn"]])
    return args, checkpoint


# A guess at the next prompt is a short sentence; JSON (`{"suggestion":null}`) is a sampler saying it has none.
SUGGESTION_LIMIT = 1000


def suggestion_text(text):
    text = text.strip() if isinstance(text, str) else ""
    if not text or len(text) > SUGGESTION_LIMIT:
        return None
    if text[0] in "{[":
        try:
            json.loads(text)
            return None
        except ValueError:
            pass
    return text


# How often a session looks for a new turn, a Stop or the idle limit while the agent is streaming.
HOUSEKEEPING = .25


def serve(port, incoming, cancel, handle, housekeeping):
    """Runs a session: events go to `handle`, and between them (when quiet, or every HOUSEKEEPING seconds) the
    session takes new turns and Stops. Returns "respawn", or None once idle for long enough."""
    outcome = housekeeping()
    if outcome:
        return outcome if outcome == "respawn" else None
    checked = time.monotonic()
    for event in incoming(port.alive, cancel, tick=True):
        if event is not None:
            outcome = handle(event)
            if outcome:
                return outcome if outcome == "respawn" else None
        if event is None or time.monotonic() - checked > HOUSEKEEPING:
            checked = time.monotonic()
            outcome = housekeeping()
            if outcome:
                return outcome if outcome == "respawn" else None
    return None


def claude_session(chat, port):
    """One Claude process serving the chat across turns. It ends when the chat lets it go (the port raises), when
    idle for long enough, or with "respawn" when a turn needs what the live process can't change (its effort)."""
    args, checkpoint = claude_args(chat)
    applied = {key: chat["options"].get(key) for key in ("model", "effort", "permission")}
    folders = chat.get("dirs") or []
    cwd = chat["cwd"]
    state = dict(running=False, states=False, forked=bool(checkpoint), note=None, turns=0)
    # Tasks the agent left running past its turn (background shells and agents), by task id.
    background = {}
    mcp = McpPanel(port)

    # session_state_changed (idle/running) is the CLI's own signal that a turn is over, or that it started one by
    # itself (a background task reported back).
    with transport(args, cwd, {"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS":"1"}) as (send, incoming):
        def control(request, request_id=None):
            send({"type":"control_request", "request_id":request_id or str(uuid.uuid4()), "request":request})

        def begin(chat):
            opts = chat["options"]
            if opts.get("model") != applied["model"]:
                control({"subtype":"set_model", "model":opts.get("model") or "default"})
            if opts.get("permission") != applied["permission"]:
                mode = opts.get("permission") or claude_default_mode(cwd)
                control({"subtype":"set_permission_mode", "mode":CLAUDE_MODES.get(mode, mode) if mode else "default"})
            applied.update(model=opts.get("model"), permission=opts.get("permission"))
            # The first turn of a fork starts the native session at the checkpoint, so it needs no context.
            text, attached = prompt(chat, state["forked"], documents=True)
            state["forked"] = False
            content = [{"type":"text","text":text}]
            for path in attached:
                kind = native_type(path)
                content.append({"type":"document" if kind == "application/pdf" else "image",
                                "source":{"type":"base64","media_type":kind,
                                          "data":base64.b64encode(Path(path).read_bytes()).decode()}})
            send({"type":"user","message":{"role":"user","content":content},"parent_tool_use_id":None,
                  "session_id":chat["native"] or ""})
            state["running"] = True
            state["turns"] += 1
            # Print mode never titles the session on its own: ask for a title from what the user said so far, on the
            # first turn and every few after it, then set it with rename_session. That writes it to the transcript,
            # where the bridge picks it up like a /rename.
            turns = sum(1 for m in chat["messages"] if m.get("role") == "user")
            if not chat.get("manualTitle") and (
                    (turns - 1) % TITLE_EVERY == 0 or not (chat["native"] and claude_title(chat["native"]))):
                control({"subtype":"generate_session_title", "description":title_brief(chat)}, "title")

        def take():
            """Gives the agent the chat's pending turn, if any; "respawn" when only a new process can take it."""
            chat = port.pending()
            if not chat:
                return None
            if chat["options"].get("effort") != applied["effort"] or chat["agent"] != "claude":
                return "respawn"
            # Folders can only be given to a process as it starts.
            if (chat.get("dirs") or []) != folders:
                return "respawn"
            # A process started for the MCP panel, before this turn existed, may resume or fork the wrong session.
            if not state["turns"] and claude_args(chat)[0] != args:
                return "respawn"
            chat = port.claim(chat)
            if chat:
                begin(chat)
            return None

        def mcp_control(op, name=None, **request):
            control(request, "mcp:%d" % mcp.track(op, name))

        def mcp_housekeeping():
            """The MCP panel's requests, mid-turn too; every change is followed by a fresh server list."""
            for r in mcp.requests():
                name = r.get("name")
                if r["op"] == "toggle":
                    mcp_control("toggle", name, subtype="mcp_toggle", serverName=name, enabled=r["enabled"])
                elif r["op"] == "reconnect":
                    mcp_control("reconnect", name, subtype="mcp_reconnect", serverName=name)
                elif r["op"] == "auth":
                    mcp_control("auth", name, subtype="mcp_authenticate", serverName=name)
                else:
                    mcp_control("list", subtype="mcp_status")
            if mcp.due():
                # A claude.ai connector's sign-in ends in the browser, not at the CLI: reconnecting picks it up.
                if mcp.auth and mcp.auth["reconnect"]:
                    mcp_control("reconnect", mcp.auth["name"], subtype="mcp_reconnect", serverName=mcp.auth["name"])
                else:
                    mcp_control("list", subtype="mcp_status")

        def mcp_reply(reply):
            ident = reply["request_id"].removeprefix("mcp:")
            op, name = mcp.take(int(ident) if ident.isdigit() else None)
            if op is None:
                return
            if reply.get("subtype") != "success":
                mcp.failed(op, name, reply.get("error"))
            elif op == "list":
                mcp.listed(claude_servers(reply.get("response") or {}), name)
            elif op == "auth" and (reply.get("response") or {}).get("authUrl"):
                found = reply["response"]
                mcp.signing_in(name, found["authUrl"], reconnect=found.get("callbackExpected") is False)
            else:
                mcp_control("list", name, subtype="mcp_status")

        def housekeeping():
            mcp_housekeeping()
            if port.interrupted():
                if state["running"]:
                    control({"subtype":"interrupt"})
                else:
                    # A Stop with no turn running ends what the agent left running.
                    for task in background:
                        control({"subtype":"stop_task", "task_id":task})
            for task in port.stopped_tasks():
                if task in background:
                    control({"subtype":"stop_task", "task_id":task})
            if not state["running"] and take() == "respawn":
                return "respawn"
            return "idle" if port.idle(state["running"] or background or mcp.waiting()) else None

        def turn_over():
            state["running"] = False
            if port.turn is not None:
                port.end_turn()
                # The context meter comes from the same process; its answer arrives whenever.
                control({"subtype":"get_context_usage"}, "context")
            return housekeeping()

        def handle(event):
            kind = event["type"]
            parent = event.get("parent_tool_use_id")
            if parent and kind in ("assistant", "user", "stream_event"):
                # A subagent's own conversation: it belongs to its Agent call, not to this reply.
                if kind != "stream_event":
                    port.update("subagent", (parent, kind, event.get("message", {}).get("model"),
                                             event.get("message", {}).get("content", [])))
                return None
            if kind == "system" and event.get("subtype") in ("task_started", "task_progress", "task_notification") \
                    and event.get("tool_use_id") and not event.get("owned_by_subagent"):
                port.update("agent", (event["tool_use_id"], agent_info(event)))
            if kind == "system" and event.get("subtype") == "init":
                port.update("native", event["session_id"])
                port.update("commands", event.get("slash_commands", []))
                if event.get("model"):
                    port.update("model", event["model"])
            elif kind == "system" and event.get("subtype") == "compact_boundary":
                port.update("tool", (event.get("uuid") or str(uuid.uuid4()), {"type":"contextCompaction"}))
            elif kind == "system" and event.get("subtype") == "task_started":
                if event.get("is_backgrounded") and not event.get("owned_by_subagent"):
                    background[event["task_id"]] = dict(id=event["task_id"], type=event.get("task_type") or "",
                                                       description=event.get("description") or "",
                                                       tool=event.get("tool_use_id"))
                    port.update("background", list(background.values()))
            elif kind == "system" and event.get("subtype") == "task_notification":
                task = background.pop(event.get("task_id"), None)
                if task is not None:
                    state["note"] = task["description"]
                    port.update("background", list(background.values()))
            elif kind == "system" and event.get("subtype") == "session_state_changed":
                state["states"] = True
                if event.get("state") == "idle":
                    return turn_over()
                if event.get("state") == "running" and port.turn is None:
                    # The agent started a turn of its own: a message waiting to be sent goes with it, otherwise its
                    # reply gets a note of why it started.
                    state["running"] = True
                    chat = port.pending()
                    chat = chat and port.claim(chat)
                    if chat:
                        begin(chat)
                    else:
                        note = state["note"]
                        port.spontaneous("Background task finished" + (": " + note if note else ""))
                    state["note"] = None
            elif kind == "control_request":
                req = event["request"]
                leave_plan = False
                if req["subtype"] == "can_use_tool":
                    answer = verdict(port.ask(req["tool_name"], req["input"]))
                    if answer["allow"]:
                        updated = answer["updatedInput"] or req["input"]
                        if req["tool_name"] == "AskUserQuestion":
                            updated = dict(updated, answers={q: ", ".join(v) for q, v in answer_lists(answer["answers"]).items()})
                        result = {"behavior":"allow","updatedInput":updated}
                        if answer["session"]:
                            result["updatedPermissions"] = req.get("permission_suggestions") or [
                                {"type":"addRules", "rules":[{"toolName":req["tool_name"]}],
                                 "behavior":"allow", "destination":"session"}]
                    else:
                        fallback = {"ExitPlanMode":"The user wants you to keep planning. Revise the plan.",
                                    "AskUserQuestion":"The user skipped the questions."}
                        result = {"behavior":"deny","message":answer["message"] or fallback.get(req["tool_name"], "Declined in Herdr")}
                    response = {"subtype":"success","response":result}
                    leave_plan = req["tool_name"] == "ExitPlanMode" and answer["allow"]
                else:
                    response = {"subtype":"error","error":"Unsupported control request"}
                send({"type":"control_response","response":dict(response,request_id=event["request_id"])})
                if leave_plan:
                    # Approving the plan returns to the mode in use before it, for this turn and the next ones.
                    back = port.read()["options"].get("prePlan") or "ask"
                    control({"subtype":"set_permission_mode", "mode":CLAUDE_MODES.get(back, back)})
                    applied["permission"] = back
                    port.update("permission", back)
                    port.update("plan", req["input"].get("plan", ""))
            elif kind == "stream_event":
                part = event["event"]
                if part["type"] == "message_start":
                    port.update("paragraph", "")
                elif part["type"] == "content_block_start":
                    block = part.get("content_block", {})
                    if block.get("type") == "thinking":
                        port.update("status", "Thinking…")
                    elif block.get("type") == "tool_use":
                        port.update("status", "Running " + block.get("name", "tool") + "…")
                elif part["type"] == "content_block_delta" and part["delta"]["type"] == "text_delta":
                    port.update("delta", part["delta"]["text"])
            elif kind in ("assistant","user"):
                if kind == "assistant" and event.get("uuid"):
                    port.update("checkpoint", event["uuid"])
                blocks = event.get("message",{}).get("content",[])
                if isinstance(blocks, list):
                    full = "".join(b.get("text","") for b in blocks if b.get("type") == "text")
                    if kind == "assistant" and full:
                        port.update("final_text", full)
                    for b in blocks:
                        if kind == "assistant" and b.get("type") == "tool_use":
                            args_in = b.get("input") or {}
                            detail = args_in.get("description") or args_in.get("command") or args_in.get("file_path") or args_in.get("pattern") or ""
                            port.update("status", (b.get("name", "tool") + (": " + " ".join(str(detail).split())[:80] if detail else "")) + "…")
                            # Entering an existing worktree by path names the folder in the call itself; the result
                            # text varies (and is a refusal when the session is already there).
                            if b.get("name") == "EnterWorktree" and isinstance(args_in.get("path"), str):
                                entered = folder_of(cwd, args_in["path"])
                                if entered:
                                    port.update("cwd", entered)
                        if kind == "user" and b.get("type") == "tool_result":
                            moved = folder_of(cwd, worktree_cwd(b.get("content")))
                            if moved:
                                port.update("cwd", moved)
                        if b.get("type") in ("tool_use","tool_result"):
                            port.update("tool", (b.get("id") or b["tool_use_id"], b))
            elif kind == "result":
                if event.get("is_error"):
                    port.update("error", event.get("result") or str(event.get("errors", "Claude failed")))
                elif event.get("result"):
                    port.update("final_text", event["result"])
                # Without the CLI's session states, a turn is over at its result once no background work is left.
                if not state["states"] and not background:
                    return turn_over()
            elif kind == "prompt_suggestion":
                # The CLI's guess at the next prompt, made after a turn; stale once another one started.
                text = suggestion_text(event.get("suggestion"))
                if text and not state["running"] and port.turn is None:
                    port.update("suggestion", text)
            elif kind == "control_response" and str(event["response"].get("request_id")).startswith("mcp:"):
                mcp_reply(event["response"])
            elif kind == "control_response" and event["response"].get("request_id") == "context":
                reply = event["response"]
                if reply.get("subtype") == "success":
                    usage = reply["response"]
                    port.update("context", dict(used=usage["totalTokens"], max=usage["maxTokens"],
                                                categories=[dict(name=c["name"], tokens=c["tokens"], kind=c["kind"]) for c in usage["categories"]]))
            elif kind == "control_response" and event["response"].get("request_id") == "title":
                reply = event["response"]
                title = reply.get("subtype") == "success" and (reply.get("response") or {}).get("title")
                if title:
                    control({"subtype":"rename_session", "title":title, "source":"host"}, "rename")
            return None

        return serve(port, incoming, lambda: control({"subtype":"interrupt"}), handle, housekeeping)
