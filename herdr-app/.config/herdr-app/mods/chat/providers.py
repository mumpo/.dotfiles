"""Bidirectional transports for one agent turn. All policy decisions come from the agent or the user."""
import base64
import json
import re
import mimetypes
import os
import queue
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from history import claude_title, models, native_commands


@contextmanager
def transport(args, cwd, env=None):
    with tempfile.TemporaryFile() as errors:
        proc = subprocess.Popen(args, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=errors, start_new_session=True, text=True,
                                env=dict(os.environ, **env) if env else None)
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


PLAN_NOTE = "Plan mode: investigate the project and propose a plan. Do not change any files."


def shell_context(m):
    text = f"<bash-input>{m['text']}</bash-input>\n<bash-stdout>{m.get('stdout', '')}</bash-stdout>" \
           f"<bash-stderr>{m.get('stderr', '')}</bash-stderr>"
    return text + (f"\n<bash-exit-code>{m['code']}</bash-exit-code>" if m.get("code") else "")


def prompt(chat, native_fork=False, plan_note=False):
    message = chat["messages"][-2]
    # A `!` run reaches the agent the way Claude Code passes it.
    text = shell_context(message) if message["role"] == "shell" else message["text"]
    if plan_note:
        text += "\n\n" + PLAN_NOTE
    if message.get("files"):
        text += "\n\nReferenced project files:\n" + "\n".join(message["files"])
    if message.get("fileContents"):
        text += "\n\nAttached file contents:\n" + json.dumps(message["fileContents"], ensure_ascii=False)
    # A fork or edit starts a new native session at this exact message boundary.
    earlier = chat["messages"][:-2]
    if not chat["native"] and not native_fork and earlier:
        context = [{k: v for k, v in m.items() if k in ("role", "text", "files", "fileContents", "images", "tools",
                                                        "stdout", "stderr", "code")}
                   for m in earlier]
        text = "Conversation so far:\n" + json.dumps(context, ensure_ascii=False) + "\n\n" + text
    return text, message.get("images", [])


# Permission modes from the chat UI, per agent. Other values pass through unchanged.
CLAUDE_MODES = {"ask":"default", "edits":"acceptEdits", "auto":"auto", "full":"bypassPermissions", "plan":"plan"}
# Codex has no plan sandbox of its own: plan is read-only, and its native plan mode is a separate collaborationMode.
CODEX_MODES = {"ask":("read-only","on-request"), "edits":("workspace-write","on-request"),
               "auto":("workspace-write","on-failure"), "full":("danger-full-access","never"),
               "plan":("read-only","on-request")}


def user_message(text, options):
    return dict(role="user", text=text, files=[], images=[], at=int(time.time() * 1000), options=options)


def answer_lists(answers):
    """{question: [labels]} from the UI's answers, whatever shape they arrive in."""
    return {q: [str(v) for v in (a if isinstance(a, list) else [a]) if str(v)] for q, a in (answers or {}).items()}


def codex(chat, update, alive, ask):
    opts = chat["options"]
    previous = chat["messages"][-3] if len(chat["messages"]) >= 3 else {}
    checkpoint = previous.get("checkpoint") if not chat["native"] else None
    plan = opts.get("permission") == "plan"
    # Native plan mode needs a model for its settings; without one, plan is read-only plus a note in the prompt.
    plan_model = (opts.get("model") or next(iter(models()), None)) if plan else None
    text, images = prompt(chat, bool(checkpoint), plan and not plan_model)
    content = [{"type":"text", "text":text, "text_elements":[]}]
    content.extend({"type":"localImage", "path":path} for path in images)
    name = text.split(maxsplit=1)[0].removeprefix("/") if text.startswith("/") else None
    if name:
        skill = native_commands("codex", chat["cwd"]).get(name)
        if skill:
            content.append({"type":"skill", "name":name, "path":skill})
    with transport(["codex", "app-server", "--stdio"], chat["cwd"]) as (send, incoming):
        def request(i, method, params):
            send(dict(id=i, method=method, params=params))
        init = {"clientInfo":{"name":"herdr_chat","title":"Herdr Chat","version":"1"}}
        if plan_model:
            init["capabilities"] = {"experimentalApi":True}
        request(1, "initialize", init)
        sid = turn_id = None
        plan_text = last_text = ""
        def cancel():
            if sid and turn_id:
                request(4, "turn/interrupt", {"threadId":sid,"turnId":turn_id})
        for event in incoming(alive, cancel):
            i, method, data = event.get("id"), event.get("method", ""), event.get("params", {})
            if i is not None and not method:
                if "error" in event:
                    raise RuntimeError(event["error"].get("message", "Codex request failed"))
                if i == 1:
                    send({"method":"initialized"})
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
                elif i == 2:
                    sid = event["result"]["thread"]["id"]
                    update("native", sid)
                    if event["result"].get("model"):
                        update("model", event["result"]["model"])
                    params = {"threadId":sid, "input":content}
                    if opts.get("effort"):
                        params["effort"] = opts["effort"]
                    if plan_model:
                        params["collaborationMode"] = {"mode":"plan", "settings":{
                            "model":plan_model, "reasoning_effort":opts.get("effort"), "developer_instructions":None}}
                    request(3, "turn/start", params)
            elif i is not None:
                if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                    answer = verdict(ask(method, data))
                    decision = ("acceptForSession" if answer["session"] else "accept") if answer["allow"] else "decline"
                    send({"id":i, "result":{"decision":decision}})
                elif method in ("applyPatchApproval", "execCommandApproval"):
                    answer = verdict(ask(method, data))
                    decision = ("approved_for_session" if answer["session"] else "approved") if answer["allow"] \
                        else {"denied":{"rejection":answer["message"] or "Declined in Herdr"}}
                    send({"id":i, "result":{"decision":decision}})
                elif method == "item/permissions/requestApproval":
                    answer = verdict(ask(method, data))
                    send({"id":i, "result":{"scope":"session" if answer["session"] else "turn",
                                            "permissions":data["permissions"] if answer["allow"] else {}}})
                elif method == "item/tool/requestUserInput":
                    questions = [dict(q, multiSelect=False) for q in data.get("questions", [])]
                    answer = verdict(ask("AskUserQuestion", {"questions":questions}))
                    given = answer_lists(answer["answers"]) if answer["allow"] else {}
                    send({"id":i, "result":{"answers":{q["id"]:{"answers":given.get(q["question"], [])} for q in questions}}})
                else:
                    send({"id":i, "error":{"code":-32601, "message":"Unsupported Herdr client request: " + method}})
            elif method == "thread/tokenUsage/updated":
                usage = data.get("tokenUsage", {})
                if usage.get("modelContextWindow"):
                    update("context", dict(used=usage["last"]["totalTokens"], max=usage["modelContextWindow"], categories=[]))
            elif method == "turn/started":
                turn_id = data["turn"]["id"]
            elif method == "item/agentMessage/delta":
                update("delta", data["delta"])
            elif method in ("item/started", "item/completed"):
                item = data["item"]
                if item["type"] == "agentMessage":
                    if method == "item/started":
                        update("paragraph", "")
                    elif item.get("text"):
                        last_text = item["text"]
                        update("final_text", item["text"])
                elif item["type"] == "plan":
                    if method == "item/completed":
                        plan_text = item.get("text") or ""
                elif item["type"] in ("commandExecution","fileChange","mcpToolCall","webSearch","dynamicToolCall"):
                    if method == "item/started":
                        label = item.get("command") or item["type"]
                        update("status", "Running " + " ".join(str(label).split())[:80] + "…")
                    update("tool", (item["id"], item))
            elif method == "turn/completed":
                turn = data["turn"]
                update("checkpoint", turn["id"])
                if turn.get("error"):
                    raise RuntimeError(turn["error"]["message"])
                proposal = plan_text or (last_text if plan and not plan_model else "")
                if plan and proposal.strip():
                    answer = verdict(ask("ExitPlanMode", {"plan":proposal}))
                    # The next turn goes through the queue: approving leaves plan mode, feedback stays in it.
                    if answer["allow"]:
                        update("plan", proposal)
                        update("enqueue", user_message("Go ahead with the plan.", dict(opts, permission=opts.get("prePlan") or "ask")))
                    elif answer["message"]:
                        update("enqueue", user_message(answer["message"], dict(opts)))
                return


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


def title_brief(chat):
    """What a chat's title is made from: the user's first message, which usually frames the work, and the latest
    ones, which say where it went. Each is cut short: the title only needs the gist."""
    asks = [" ".join(m["text"].split())[:300] for m in chat["messages"] if m.get("role") == "user" and m.get("text")]
    asks = asks[:1] + asks[1:][-2 * TITLE_EVERY:]
    return "\n".join("User: " + ask for ask in asks)


def claude(chat, update, alive, ask, queued=lambda: False):
    opts = chat["options"]
    args = ["claude", "-p", "--verbose", "--input-format","stream-json","--output-format","stream-json",
            "--include-partial-messages", "--permission-prompt-tool", "stdio"]
    for key, flag in (("model","--model"), ("effort","--effort"), ("permission","--permission-mode")):
        if opts.get(key):
            args.extend([flag, CLAUDE_MODES.get(opts[key], opts[key]) if key == "permission" else opts[key]])
    previous = chat["messages"][-3] if len(chat["messages"]) >= 3 else {}
    checkpoint = previous.get("checkpoint") if not chat["native"] else None
    if chat["native"]:
        args.extend(["--resume", chat["native"]])
    elif checkpoint:
        args.extend(["--resume", checkpoint["session"], "--fork-session", "--resume-session-at", checkpoint["turn"]])
    text, images = prompt(chat, bool(checkpoint))
    content = [{"type":"text","text":text}]
    for path in images:
        content.append({"type":"image","source":{"type":"base64","media_type":mimetypes.guess_type(path)[0],
                       "data":base64.b64encode(Path(path).read_bytes()).decode()}})
    # session_state_changed (idle/running) is the CLI's own signal that the turn is over, background agents included.
    with transport(args, chat["cwd"], {"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS":"1"}) as (send, incoming):
        send({"type":"user","message":{"role":"user","content":content},"parent_tool_use_id":None,
              "session_id":chat["native"] or ""})
        # Print mode never titles the session on its own: ask for a title from what the user said so far, on the
        # first turn and every few after it, then set it with rename_session. That writes it to the transcript,
        # where the bridge picks it up like a /rename.
        turns = sum(1 for m in chat["messages"] if m.get("role") == "user")
        titling = not chat.get("manualTitle") and (
            (turns - 1) % TITLE_EVERY == 0 or not (chat["native"] and claude_title(chat["native"])))
        if titling:
            send({"type":"control_request", "request_id":"title",
                  "request":{"subtype":"generate_session_title", "description":title_brief(chat)}})
        # Set once the turn is over and only the title is awaited: when to stop waiting for it.
        measured = None
        # `result` ends a model turn, not the work: background agents keep running and report back as a follow-up
        # turn on this same process. Killing it on the first `result` would stop them, so wait for them here.
        background = set()
        resulted = idle = False
        states = False
        def waiting():
            update("status", "Waiting for %d background agent%s…" % (len(background), "" if len(background) == 1 else "s"))
        def cancel():
            send({"type":"control_request", "request_id":str(uuid.uuid4()), "request":{"subtype":"interrupt"}})
        for event in incoming(alive, cancel, tick=True):
            if event is None:
                # Quiet: a message the user queued while we wait for background agents ends the wait.
                if resulted and queued():
                    return
                if measured and time.monotonic() > measured:
                    return
                continue
            kind = event["type"]
            parent = event.get("parent_tool_use_id")
            if parent and kind in ("assistant", "user", "stream_event"):
                # A subagent's own conversation: it belongs to its Agent call, not to this reply.
                if kind != "stream_event":
                    update("subagent", (parent, kind, event.get("message", {}).get("model"),
                                        event.get("message", {}).get("content", [])))
                continue
            if kind == "system" and event.get("subtype") in ("task_started", "task_progress", "task_notification") \
                    and event.get("tool_use_id") and not event.get("owned_by_subagent"):
                update("agent", (event["tool_use_id"], agent_info(event)))
            if kind == "system" and event.get("subtype") == "init":
                update("native", event["session_id"])
                update("commands", event.get("slash_commands", []))
                if event.get("model"):
                    update("model", event["model"])
            elif kind == "system" and event.get("subtype") == "task_started":
                if event.get("is_backgrounded") and not event.get("owned_by_subagent"):
                    background.add(event["task_id"])
                    if resulted:
                        waiting()
            elif kind == "system" and event.get("subtype") == "task_notification":
                background.discard(event.get("task_id"))
                if resulted and background:
                    waiting()
                else:
                    # A report triggers a follow-up turn on this process; the next `result` is the one that counts.
                    resulted = False
            elif kind == "system" and event.get("subtype") == "session_state_changed":
                states = True
                idle = event.get("state") == "idle"
            elif kind == "control_request":
                req = event["request"]
                if req["subtype"] == "can_use_tool":
                    answer = verdict(ask(req["tool_name"], req["input"]))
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
                if req["subtype"] == "can_use_tool" and leave_plan:
                    # Approving the plan returns to the mode in use before it, for this turn and the next ones.
                    back = opts.get("prePlan") or "ask"
                    send({"type":"control_request", "request_id":str(uuid.uuid4()),
                          "request":{"subtype":"set_permission_mode", "mode":CLAUDE_MODES.get(back, back)}})
                    update("permission", back)
                    update("plan", req["input"].get("plan", ""))
            elif kind == "stream_event":
                part = event["event"]
                if part["type"] == "message_start":
                    update("paragraph", "")
                elif part["type"] == "content_block_start":
                    block = part.get("content_block", {})
                    if block.get("type") == "thinking":
                        update("status", "Thinking…")
                    elif block.get("type") == "tool_use":
                        update("status", "Running " + block.get("name", "tool") + "…")
                elif part["type"] == "content_block_delta" and part["delta"]["type"] == "text_delta":
                    update("delta", part["delta"]["text"])
            elif kind in ("assistant","user"):
                if kind == "assistant" and event.get("uuid"):
                    update("checkpoint", event["uuid"])
                blocks = event.get("message",{}).get("content",[])
                if isinstance(blocks, list):
                    full = "".join(b.get("text","") for b in blocks if b.get("type") == "text")
                    if kind == "assistant" and full:
                        update("final_text", full)
                    for b in blocks:
                        if kind == "assistant" and b.get("type") == "tool_use":
                            args_in = b.get("input") or {}
                            detail = args_in.get("description") or args_in.get("command") or args_in.get("file_path") or args_in.get("pattern") or ""
                            update("status", (b.get("name", "tool") + (": " + " ".join(str(detail).split())[:80] if detail else "")) + "…")
                            # Entering an existing worktree by path names the folder in the call itself; the result
                            # text varies (and is a refusal when the session is already there).
                            if b.get("name") == "EnterWorktree" and isinstance(args_in.get("path"), str):
                                entered = folder_of(chat["cwd"], args_in["path"])
                                if entered:
                                    update("cwd", entered)
                        if kind == "user" and b.get("type") == "tool_result":
                            moved = folder_of(chat["cwd"], worktree_cwd(b.get("content")))
                            if moved:
                                update("cwd", moved)
                        if b.get("type") in ("tool_use","tool_result"):
                            update("tool", (b.get("id") or b["tool_use_id"], b))
            elif kind == "result":
                if event.get("is_error"):
                    raise RuntimeError(event.get("result") or str(event.get("errors", "Claude failed")))
                if event.get("result"):
                    update("final_text", event["result"])
                resulted = True
                if background:
                    waiting()
            elif kind == "control_response" and event["response"].get("request_id") == "context":
                reply = event["response"]
                if reply.get("subtype") == "success":
                    usage = reply["response"]
                    update("context", dict(used=usage["totalTokens"], max=usage["maxTokens"],
                                           categories=[dict(name=c["name"], tokens=c["tokens"], kind=c["kind"]) for c in usage["categories"]]))
                # The title is written once the CLI has it: don't end the process before that.
                if not titling:
                    return
                measured = time.monotonic() + 10
            elif kind == "control_response" and event["response"].get("request_id") in ("title", "rename"):
                reply = event["response"]
                title = reply["request_id"] == "title" and reply.get("subtype") == "success" \
                    and (reply.get("response") or {}).get("title")
                if title:
                    send({"type":"control_request", "request_id":"rename",
                          "request":{"subtype":"rename_session", "title":title, "source":"host"}})
                else:
                    titling = False
                    if measured:
                        return
            # Over once the CLI says idle (it knows about its background agents); without that signal, once none are left.
            if resulted and (idle if states else not background):
                # The context meter comes from the same process; wait for its answer, then finish.
                resulted = False
                send({"type":"control_request", "request_id":"context", "request":{"subtype":"get_context_usage"}})
