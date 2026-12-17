"""Small local commands for the Herdr view; detached workers own agent stdio for a turn."""
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

import history
import providers
from store import ROOT, connect, finish, fresh, read, save, stop, transaction


def worker(db, key, job):
    # Wait until the sender commits its reservation.
    with transaction(db):
        pass

    def alive():
        return read(db, key)["job"] == job

    def change(fn):
        with transaction(db):
            chat = read(db, key)
            if chat["job"] != job:
                raise InterruptedError()
            fn(chat)
            save(db, chat)

    def update(kind, value):
        def apply(chat):
            reply = chat["messages"][-1]
            if kind in ("native", "commands", "context", "cwd", "model"):
                chat[kind] = value
            elif kind == "plan":
                reply["plan"] = value
            elif kind == "permission":
                chat["options"]["permission"] = value
            elif kind == "enqueue":
                chat["queue"].insert(0, value)
            elif kind == "checkpoint":
                reply["checkpoint"] = {"session":chat["native"], "turn":value}
            elif kind == "paragraph":
                reply["prefix"] = reply["text"].rstrip()
                reply["text"] = reply["prefix"]
            elif kind == "status":
                reply["status"] = value
            elif kind == "delta":
                reply.pop("status", None)
                if reply.get("prefix") and reply["text"] == reply["prefix"]:
                    reply["text"] += "\n\n"
                reply["text"] += value
            elif kind == "final_text":
                reply["text"] = "\n\n".join(filter(None, [reply.get("prefix"), value]))
            elif kind == "tool":
                ident, item = value
                tools = reply.setdefault("tools", {})
                if ident not in tools:
                    # Text length at arrival lets the UI interleave actions with the text.
                    tools[ident] = {"pos": len(reply["text"].rstrip())}
                tools[ident].update(item)
            elif kind == "agent":
                ident, info = value
                tool = reply.setdefault("tools", {}).setdefault(ident, {"pos": len(reply["text"].rstrip())})
                agent = tool.setdefault("agent", {})
                agent.update(info)
                if "ended" in info:
                    # Where the reply had got to when the agent finished: its row settles there.
                    agent["endPos"] = len(reply["text"].rstrip())
            elif kind == "subagent":
                parent, role, model, blocks = value
                tool = reply.setdefault("tools", {}).setdefault(parent, {"pos": len(reply["text"].rstrip())})
                record_subagent(tool.setdefault("agent", {}), role, model, blocks)
        change(apply)

    def ask(name, details):
        token = str(uuid.uuid4())
        change(lambda c: c.update(approval=dict(token=token, name=name, details=details)))
        while alive():
            approval = read(db, key)["approval"]
            if approval and "allow" in approval:
                change(lambda c: c.update(approval=None))
                return dict(allow=approval["allow"], session=approval.get("session", False),
                            message=approval.get("message", ""), answers=approval.get("answers"),
                            updatedInput=approval.get("updatedInput"))
            time.sleep(.15)
        raise InterruptedError()

    try:
        while alive():
            chat = read(db, key)
            run = chat["messages"][-2]
            if run["role"] == "shell" and "code" not in run:
                # A `!` turn: the command runs first, its output shown as it comes, then the agent sees it.
                show = lambda out: change(lambda c: c["messages"][-2].update(out))
                show(run_shell(run["text"], chat["cwd"], alive, show))
                chat = read(db, key)
            if chat["agent"] == "codex":
                providers.codex(chat, update, alive, ask)
            else:
                providers.claude(chat, update, alive, ask, lambda: bool(read(db, key)["queue"]))
            def advance(c):
                if c["queue"]:
                    finish(c)
                    next_message = c["queue"].pop(0)
                    c["options"] = next_message.pop("options", c["options"])
                    append_turn(c, next_message)
                else:
                    stop(c)
            change(advance)
    except InterruptedError:
        pass
    except Exception as exc:
        with transaction(db):
            chat = read(db, key)
            if chat["job"] == job:
                stop(chat)
                chat["error"] = str(exc)
                save(db, chat)


SUBAGENT_OUTPUT = 4000


def record_subagent(agent, role, model, blocks):
    """Fold one subagent message into its transcript: text, and its tools placed in that text like a reply's."""
    log = agent.setdefault("log", {"text": "", "tools": {}, "hidden": []})
    if model:
        agent["model"] = model
    if not isinstance(blocks, list):
        return
    def say(text):
        if text and text.strip():
            log["text"] = (log["text"].rstrip() + "\n\n" if log["text"].strip() else "") + text.strip()
    for b in blocks:
        kind = b.get("type")
        if role == "assistant" and kind == "text":
            say(b.get("text", ""))
        elif role == "assistant" and kind == "tool_use":
            if b.get("name") == "SubagentHandback":
                # The handback is the agent's final word to its caller: show it as its text.
                say(str((b.get("input") or {}).get("message", "")))
                log["hidden"].append(b.get("id"))
            else:
                log["tools"].setdefault(b["id"], {"pos": len(log["text"].rstrip())}).update(b)
        elif role == "user" and kind == "tool_result" and b.get("tool_use_id") not in log["hidden"]:
            result = dict(b)
            content = result.get("content")
            if isinstance(content, list):
                content = "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
            if isinstance(content, str) and len(content) > SUBAGENT_OUTPUT:
                content = content[:SUBAGENT_OUTPUT] + "\n…"
            result["content"] = content
            log["tools"].setdefault(b["tool_use_id"], {"pos": len(log["text"].rstrip())}).update(result)


def append_turn(chat, message):
    first = not any(m["role"] == "user" for m in chat["messages"])
    chat["messages"].extend([message, {"role":"assistant", "text":""}])
    if first and chat["title"] == "Chat":
        chat["title"] = " ".join(message["text"].split())[:52] or "Image"


def start_turn(chat, message, options):
    chat.update(options=options, error="", job=str(uuid.uuid4()))
    append_turn(chat, message)
    proc = subprocess.Popen([sys.executable,__file__,"worker",chat["id"],chat["job"]],
                            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                            start_new_session=True)
    chat["pid"] = proc.pid


def retitle(chat):
    """Follow the title Claude Code gives the conversation, unless the tab was renamed by hand."""
    if chat["agent"] != "claude" or not chat["native"] or chat.get("manualTitle"):
        return False
    title = history.claude_title(chat["native"])
    if not title or title == chat["title"]:
        return False
    chat["title"] = title
    return True


def assign(db, slot, chat):
    other = db.execute("SELECT slot FROM tabs WHERE chat=?", (chat["id"],)).fetchone()
    if other and other[0] != slot:
        raise ValueError("This conversation is already open.")
    save(db, chat)
    db.execute("INSERT OR REPLACE INTO bindings VALUES(?,?)", (slot, chat["id"]))
    db.execute("INSERT OR REPLACE INTO tabs VALUES(?,?)", (slot, chat["id"]))


_projects = {}


def project_of(cwd):
    """(project, checkout) of a folder: the repo's main folder and "Main checkout" / the worktree's name."""
    if cwd not in _projects:
        name = os.path.basename(cwd.rstrip("/")) or cwd
        project, checkout = cwd, None
        if os.path.isdir(cwd):
            out = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
                                 cwd=cwd, capture_output=True, text=True)
            lines = out.stdout.split("\n")
            if out.returncode == 0 and len(lines) >= 2:
                git_dir, common = lines[0], lines[1]
                project = os.path.dirname(common) if os.path.basename(common) == ".git" else common
                checkout = "Main checkout" if git_dir == common else name
        else:
            checkout = name
        _projects[cwd] = (project, checkout)
    return _projects[cwd]


def summary(agent, messages, **extra):
    users = [m["text"] for m in messages if m["role"] == "user"]
    replies = [m["text"] for m in messages if m["role"] == "assistant"]
    squash = lambda text: " ".join(text.split())
    return dict(agent=agent, title=squash(users[0])[:200] if users else "", last=squash(replies[-1])[:400] if replies else "",
                count=len(messages), **extra)


def sessions(db, cwd, scope, query, live_tabs=()):
    """Resumable conversations for the history modal: this project's, or every project's."""
    active = {r[0] for r in db.execute("SELECT chat FROM tabs")}
    active.update(key for key, tab in db.execute("SELECT chat,tab FROM bindings JOIN hosts USING(slot)")
                  if tab in live_tabs)
    here = project_of(cwd)[0]
    native = set()
    rows = []
    def add(key, row, body):
        if not row["count"] or (query and query not in body):
            return
        project, checkout = project_of(row["cwd"])
        if scope == "project" and project != here:
            return
        rows.append(dict(row, id=key, project=os.path.basename(project.rstrip("/")) or project, checkout=checkout))
    for key, raw, updated in db.execute("SELECT id,data,updated FROM chats").fetchall():
        c = json.loads(raw)
        native.update(filter(None, [c["native"], *c.get("previousNative", [])]))
        if key not in active and c["messages"]:
            body = "\n".join([c["title"], *(m["text"] for m in c["messages"])]).lower()
            add(key, summary(c["agent"], c["messages"], cwd=c["cwd"], updated=updated), body)
    for agent, sid, path, title, row_cwd in history.all_native_files():
        if sid in native:
            continue
        try:
            stamp = path.stat().st_mtime_ns
        except OSError:
            continue
        row = db.execute("SELECT data FROM sessions_cache WHERE path=? AND stamp=?", (str(path), stamp)).fetchone()
        if row:
            data = json.loads(row[0])
        else:
            info = {}
            msgs, _ = history.transcript(agent, path, None, info)
            data = dict(summary(agent, msgs, cwd=row_cwd or info.get("cwd") or cwd, updated=stamp / 1e9),
                        body="\n".join(m["text"] for m in msgs).lower())
            with db:
                db.execute("INSERT OR REPLACE INTO sessions_cache VALUES(?,?,?)", (str(path), stamp, json.dumps(data)))
        add(agent + ":" + sid, data, data["body"] if query else "")
    rows.sort(key=lambda r: r["updated"], reverse=True)
    return rows[:300]


def import_chat(db, cwd, key):
    """The chat to resume; a conversation from another folder moves this tab there (`chat["cwd"]`)."""
    if ":" not in key:
        return read(db, key)
    agent_name, session = key.split(":", 1)
    for (raw,) in db.execute("SELECT data FROM chats"):
        existing = json.loads(raw)
        if existing["agent"] == agent_name and existing["native"] == session:
            return existing
    for agent, sid, path, title, row_cwd in history.all_native_files():
        if key == agent + ":" + sid:
            info = {}
            msgs, label = history.transcript(agent, path, None, info)
            if msgs:
                where = row_cwd or info.get("cwd") or cwd
                chat = fresh(where if os.path.isdir(where) else cwd, agent)
                chat.update(native=sid, messages=msgs, title=label or title or msgs[0]["text"][:52])
                return chat
    raise ValueError("The native transcript is no longer available.")


def clipboard_image():
    path = ROOT / (str(uuid.uuid4()) + ".png")
    script = """ObjC.import('AppKit');function run(args) {
      const board = $.NSPasteboard.generalPasteboard;
      let data = board.dataForType($.NSPasteboardTypePNG);
      if (data.isNil()) data = board.dataForType($.NSPasteboardTypeTIFF);
      if (data.isNil()) throw Error('Clipboard has no image');
      const rep = $.NSBitmapImageRep.imageRepWithData(data);
      const png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      if (!png.writeToFileAtomically(args[0], true)) throw Error('Cannot save image');
    }"""
    result = subprocess.run(["osascript","-l","JavaScript","-e",script,str(path)], capture_output=True, text=True)
    if result.returncode:
        raise ValueError(result.stderr.strip() or "Cannot read the clipboard image.")
    try:
        return attachment(path, ".png")
    finally:
        path.unlink(missing_ok=True)


def attachment(path, suffix):
    # Capture dropped and pasted images before the source file moves or a queued turn starts.
    digest = hashlib.sha256()
    with path.open("rb") as source, tempfile.NamedTemporaryFile(dir=ROOT, delete=False) as copy:
        temporary = Path(copy.name)
        try:
            while True:
                block = source.read(1024 * 1024)
                if not block:
                    break
                digest.update(block)
                copy.write(block)
            copy.flush()
            target = ROOT / (digest.hexdigest() + suffix)
            temporary.replace(target)
            return str(target)
        finally:
            temporary.unlink(missing_ok=True)


def attachments(message, cwd, names=None):
    # `names`: display names for paths whose own name is not the original (pasted or re-attached).
    names = names or {}
    images = []
    labels = []
    vectors = []
    for value in message["images"]:
        path = Path(value)
        if path.suffix.lower() == ".svg":
            # Models take no SVG as an image; it is text, so send its markup like a file.
            if not path.is_file() or path.stat().st_size > 256 * 1024:
                raise ValueError("Choose an SVG under 256 KB.")
            message.setdefault("fileContents", {})[path.name] = path.read_text()
            vectors.append(path.name)
            continue
        if path.suffix.lower() not in (".png",".jpg",".jpeg",".gif",".webp"):
            raise ValueError("Choose a PNG, JPEG, GIF, or WebP image.")
        # A pasted image is saved under a hash; the app's data folder holds the copies.
        label = names.get(value) or ("Pasted image" + path.suffix.lower() if ROOT in path.parents else path.name)
        images.append(attachment(path, path.suffix.lower()))
        labels.append(label)
    for value in message["files"]:
        path = (Path(cwd) / value).resolve()
        if os.path.commonpath([cwd, str(path)]) != cwd or not path.is_file():
            raise ValueError("Choose a file inside this project.")
        # Larger and binary files are referenced by path for the agent's file tools.
        if path.stat().st_size <= 256 * 1024:
            try:
                content = path.read_text()
                if "\0" not in content:
                    message.setdefault("fileContents", {})[value] = content
            except UnicodeDecodeError:
                pass
    message["images"] = images
    message["imageNames"] = labels
    message["files"] = [*message["files"], *vectors]


SHELL_OUTPUT = 30000
SHELL_FLUSH = .3


def tail(text):
    return text if len(text) <= SHELL_OUTPUT else "…" + text[-SHELL_OUTPUT:]


def run_shell(command, cwd, alive=lambda: True, progress=lambda out: None):
    """A `!` command, run as the person's interactive shell would: rc files loaded, their startup noise dropped.
    Its output goes to `progress` as it comes; a stopped turn (`alive()` false) ends it."""
    read_err, write_err = os.pipe()
    env = {**os.environ, "HERDR_SHELL_CMD": command}
    # The rc files talk to fd 2 (/dev/null); the command gets the real stderr back from the extra pipe.
    script = f'exec 2>&{write_err} {write_err}>&-; eval "$HERDR_SHELL_CMD"'
    proc = subprocess.Popen([os.environ.get("SHELL") or "/bin/sh", "-i", "-c", script], cwd=cwd, env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            pass_fds=(write_err,), start_new_session=True)
    os.close(write_err)
    streams, lock = dict(stdout=bytearray(), stderr=bytearray()), threading.Lock()
    def pump(pipe, buf):
        with pipe:
            for chunk in iter(lambda: pipe.read1(65536), b""):
                with lock:
                    buf += chunk
                    del buf[:-4 * SHELL_OUTPUT]
    pumps = [threading.Thread(target=pump, args=pair, daemon=True)
             for pair in ((proc.stdout, streams["stdout"]), (os.fdopen(read_err, "rb"), streams["stderr"]))]
    for p in pumps:
        p.start()
    def output():
        with lock:
            return {k: tail(v.decode("utf-8", "replace")) for k, v in streams.items()}
    shown = None
    try:
        while proc.poll() is None:
            if not alive():
                raise InterruptedError()
            time.sleep(SHELL_FLUSH)
            if output() != shown:
                shown = output()
                progress(shown)
    finally:
        if proc.poll() is None:
            # Stopped: the whole group goes, with a moment to clean up first.
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(2)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
    # Background children can hold the pipes open: don't wait on them for long.
    for p in pumps:
        p.join(2)
    return dict(output(), code=proc.returncode)


def dispatch(db, action, p):
    if action == "paste":
        return clipboard_image()
    if action == "agents":
        return [a for a in ("codex", "claude") if shutil.which(a)] or ["claude", "codex"]
    cwd = os.path.realpath(p["cwd"])
    if action == "catalog":
        return providers.catalog(p["agent"], cwd)
    if action == "files":
        result = subprocess.run(["rg","--files","--hidden","-g","!.git","--null"], cwd=cwd,
                                capture_output=True, check=False)
        return [s for s in os.fsdecode(result.stdout).split("\0") if s and p["query"].lower() in s.lower()][:12]
    if action == "sessions" and p.get("liveTabs"):
        # Recover leases after an unclean app exit, including previously hidden tabs.
        with transaction(db):
            for slot, key, tab in db.execute("SELECT tabs.slot,chat,tab FROM tabs JOIN hosts USING(slot)").fetchall():
                if tab not in p["liveTabs"]:
                    stale = read(db, key)
                    stop(stale)
                    save(db, stale)
                    db.execute("DELETE FROM tabs WHERE slot=?", (slot,))
    if action == "sessions":
        return sessions(db, cwd, p.get("scope", "project"), p.get("query", "").strip().lower(), p.get("liveTabs", ()))
    if action == "sessions":
        return sessions(db, cwd, p.get("scope", "project"), p.get("query", "").strip().lower(), p.get("liveTabs", ()))
    slot = p["slot"]
    if action == "shell":
        with transaction(db):
            row = db.execute("SELECT chat FROM tabs WHERE slot=?", (slot,)).fetchone()
            if not row:
                raise ValueError("This chat tab has closed.")
            chat = read(db, row[0])
            # Like Claude Code, the run goes to the agent as a turn of its own, so it can comment on it.
            # The turn's worker runs it (no "code" yet): it can be watched, stopped and queued behind.
            message = dict(role="shell", text=p["command"], files=[], images=[], at=int(time.time()*1000),
                           stdout="", stderr="")
            if chat["job"]:
                message["options"] = p["options"]
                chat["queue"].append(message)
            else:
                if not chat["messages"] and not chat["native"]:
                    chat["agent"] = p["agent"]
                start_turn(chat, message, p["options"])
            save(db, chat)
            return chat
    with transaction(db):
        row = db.execute("SELECT chat FROM tabs WHERE slot=?", (slot,)).fetchone()
        if action == "close" and not row:
            return
        if not row and action != "open":
            raise ValueError("This chat tab has closed.")
        chat = read(db, row[0]) if row else fresh(cwd, p.get("agent","codex"))
        if action == "open":
            if p.get("tab"):
                db.execute("INSERT OR REPLACE INTO hosts VALUES(?,?)", (slot,p["tab"]))
            binding = db.execute("SELECT chat FROM bindings WHERE slot=?", (slot,)).fetchone()
            if not row and binding:
                chat = read(db, binding[0])
            elif not row and p.get("fork"):
                original = read(db, p["fork"]["id"])
                chat.update(agent=original["agent"], options=original["options"], title=original["title"],
                            messages=original["messages"][:p["fork"]["index"]+1])
            assign(db, slot, chat)
        elif action == "resume":
            # Resolve and reserve before displacing the current chat (one transaction).
            if chat["job"] and not p.get("confirmed"):
                return {"confirmation": True}
            next_chat = import_chat(db, cwd, p["id"])
            stop(chat)
            save(db, chat)
            assign(db, slot, next_chat)
            chat = next_chat
        elif action == "clear":
            # The old chat stays in history (resumable); this tab gets a blank one.
            next_chat = fresh(cwd, chat["agent"])
            next_chat["options"] = chat["options"]
            stop(chat)
            save(db, chat)
            assign(db, slot, next_chat)
            chat = next_chat
        elif action == "close":
            stop(chat)
            db.execute("DELETE FROM tabs WHERE slot=?", (slot,))
        elif action == "title":
            chat["title"] = p["title"]
            # Only a rename made in the tab bar comes this way: it stops the title following the agent's.
            chat["manualTitle"] = True
        elif action == "stop":
            stop(chat)
        elif action == "approve":
            a = chat["approval"]
            if a and a["token"] == p["token"]:
                a["allow"] = p["allow"] is True
                a["session"] = p.get("session") is True
                a["message"] = str(p.get("message") or "")[:2000]
                # Answers to clarifying questions, or a replacement tool input.
                a["answers"] = p.get("answers") if isinstance(p.get("answers"), dict) else None
                a["updatedInput"] = p.get("updatedInput") if isinstance(p.get("updatedInput"), dict) else None
        elif action == "send":
            message = dict(role="user", text=p["text"], files=p.get("files",[]), images=p.get("images",[]), at=int(time.time()*1000))
            attachments(message, cwd, p.get("imageNames"))
            if chat["job"]:
                if p.get("edit") is not None:
                    raise ValueError("Stop the active turn before editing.")
                message["options"] = p["options"]
                chat["queue"].append(message)
            else:
                index = p.get("edit")
                if index is not None:
                    if index < 0 or chat["messages"][index]["role"] != "user":
                        raise ValueError("Select a user message to edit.")
                    chat["messages"] = chat["messages"][:index]
                    # Earlier messages changed: a client's cached ones are no longer valid.
                    chat["epoch"] = chat.get("epoch", 0) + 1
                    if chat["native"]:
                        chat.setdefault("previousNative", []).append(chat["native"])
                    chat["native"] = None
                if not chat["messages"] and not chat["native"]:
                    chat["agent"] = p["agent"]
                start_turn(chat, message, p["options"])
        elif action == "tool":
            tool = chat["messages"][p["msg"]]["tools"][p["id"]]
            return {field: tool.get(field) for field in LAZY_FIELDS}
        elif action == "state":
            if retitle(chat):
                save(db, chat)
            if chat["job"] and chat.get("pid"):
                try:
                    os.kill(chat["pid"],0)
                except ProcessLookupError:
                    stop(chat)
                    chat["error"] = "The agent process ended unexpectedly."
                else:
                    return chat
            else:
                return chat
        else:
            raise ValueError("Unknown action")
        save(db, chat)
        return None if action == "close" else chat


LAZY_FIELDS = ("content", "aggregatedOutput")
LAZY_OUTPUT = 4000
PREVIEW_LINES = 14


def lighten(message):
    """Send big tool outputs as a preview; the view fetches the rest with the "tool" action."""
    for field in ("fileContents", "prefix", "checkpoint"):
        message.pop(field, None)
    for tool in (message.get("tools") or {}).values():
        # A subagent's result is its drawer's Result section: keep it whole.
        if tool.get("name") in ("Agent", "Task"):
            continue
        for field in LAZY_FIELDS:
            value = tool.get(field)
            if isinstance(value, list):
                value = "\n".join(b if isinstance(b, str) else b["text"] if isinstance(b, dict) and isinstance(b.get("text"), str)
                                  else json.dumps(b) for b in value)
            if isinstance(value, str) and len(value) > LAZY_OUTPUT:
                tool[field] = "\n".join(value.split("\n", PREVIEW_LINES)[:PREVIEW_LINES])[:LAZY_OUTPUT]
                tool["more"] = len(value)


def shape(result, known):
    """The chat for the view: nothing when it holds this rev, else the messages from its last one on."""
    if not (isinstance(result, dict) and "messages" in result):
        return result
    messages = result["messages"]
    fits = (isinstance(known, dict) and known.get("id") == result["id"] and known.get("epoch", 0) == result.get("epoch", 0)
            and isinstance(known.get("have"), int) and 0 < known["have"] <= len(messages))
    if fits and known.get("rev") == result.get("rev"):
        return {"same": True, "id": result["id"], "rev": result.get("rev")}
    # Only the last two messages ever change in place (a `!` run and the reply in flight); earlier ones are as
    # the view has them.
    start = max(0, known["have"] - 2) if fits else 0
    for message in messages[start:]:
        lighten(message)
    if not fits:
        return result
    out = {k: v for k, v in result.items() if k != "messages"}
    out.update(base=known.get("rev"), start=start, tail=messages[start:])
    return out


if __name__ == "__main__":
    try:
        db = connect()
        if sys.argv[1] == "worker":
            worker(db, sys.argv[2], sys.argv[3])
        else:
            payload = json.loads(sys.argv[2])
            print(json.dumps(shape(dispatch(db, sys.argv[1], payload), payload.get("known"))))
    except Exception as exc:
        sys.exit(str(exc))
