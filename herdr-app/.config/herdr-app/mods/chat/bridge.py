"""Small local commands for the Herdr view; detached workers own a chat's agent process across turns."""
import hashlib
import json
import os
import re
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
from store import ROOT, connect, finish, fresh, read, release, save, stop, transaction


# How long a chat's agent process stays up with nothing to do: no turn, no background task, no question pending.
IDLE_LIMIT = float(os.environ.get("HERDR_CHAT_IDLE") or 20 * 60)
# Updates about the reply in flight; they go nowhere once that turn was stopped or replaced.
REPLY_UPDATES = {"paragraph", "status", "delta", "final_text", "tool", "agent", "subagent", "checkpoint", "plan", "dismissedPlan",
                 "enqueue", "error", "shell"}


class Port:
    """What an agent session (one process serving a chat across turns) asks of the chat. It holds the chat's
    worker lease: once the lease changes hands (tab closed, chat cleared, edited), every call ends the session."""

    def __init__(self, db, key, lease):
        self.db, self.key, self.lease = db, key, lease
        # The chat's turn the agent is answering, if any.
        self.turn = None
        self.quiet = time.monotonic()

    def read(self):
        chat = read(self.db, self.key)
        if (chat.get("worker") or {}).get("id") != self.lease:
            raise InterruptedError()
        return chat

    def alive(self):
        try:
            self.read()
        except InterruptedError:
            return False
        return True

    def change(self, fn):
        with transaction(self.db):
            chat = self.read()
            result = fn(chat)
            save(self.db, chat)
        return result

    def current(self):
        """Whether the turn being answered is still the chat's (not stopped, not replaced)."""
        return self.turn is not None and self.read()["job"] == self.turn

    def update(self, kind, value):
        turn = self.turn
        def apply(chat):
            if kind in REPLY_UPDATES and (turn is None or chat["job"] != turn):
                return
            reply = chat["messages"][-1] if chat["messages"] else {}
            if kind in ("native", "commands", "context", "cwd", "model", "background", "suggestion"):
                chat[kind] = value
            elif kind == "mcp":
                chat["mcp"] = {**(chat.get("mcp") or {}), **value}
            elif kind == "error":
                chat["error"] = value
            elif kind == "shell":
                chat["messages"][-2].update(value)
            elif kind == "plan":
                reply["plan"] = value
            elif kind == "dismissedPlan":
                reply["dismissedPlan"] = value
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
        self.change(apply)

    def ask(self, name, details):
        token = str(uuid.uuid4())
        self.change(lambda c: c.update(approval=dict(token=token, name=name, details=details)))
        while True:
            chat = self.read()
            if chat["job"] != self.turn:
                # Stopped while asking: the agent is told no, and the interrupt follows.
                return dict(allow=False, message="Stopped in Herdr")
            approval = chat["approval"]
            if approval and "allow" in approval:
                self.change(lambda c: c.update(approval=None))
                return dict(allow=approval["allow"], session=approval.get("session", False),
                            message=approval.get("message", ""), answers=approval.get("answers"),
                            updatedInput=approval.get("updatedInput"))
            time.sleep(.15)

    def pending(self):
        """The chat, when it holds a turn the agent hasn't been given yet."""
        chat = self.read()
        return chat if chat["job"] and chat.get("sent") != chat["job"] else None

    def claim(self, chat):
        """Takes the pending turn: from now on the agent answers it. A `!` run goes first, its output shown as it
        comes; the chat as the agent should see it, or None when the run was stopped."""
        job = chat["job"]
        def take(c):
            if c["job"] != job:
                return False
            c["sent"] = job
            return True
        if not self.change(take):
            return None
        self.turn = job
        run = chat["messages"][-2]
        if run["role"] == "shell" and "code" not in run:
            show = lambda out: self.update("shell", out)
            try:
                show(run_shell(run["text"], chat["cwd"], self.current, show))
            except InterruptedError:
                self.turn = None
                return None
        return self.read()

    def end_turn(self):
        """The agent finished the turn: the next queued message becomes the chat's turn, or the chat goes idle."""
        turn, self.turn = self.turn, None
        def advance(c):
            if c["job"] != turn:
                return
            if c["queue"]:
                finish(c)
                next_message = c["queue"].pop(0)
                c["options"] = next_message.pop("options", c["options"])
                append_turn(c, next_message)
                c["job"] = str(uuid.uuid4())
            else:
                stop(c)
        self.change(advance)

    def spontaneous(self, text):
        """The agent started a turn of its own (a background task reported back): it gets a reply after a note
        saying why, so every reply still follows the message that prompted it."""
        def start(c):
            if c["job"]:
                return None
            c["messages"].extend([dict(role="event", text=text, at=int(time.time() * 1000)), {"role":"assistant", "text":""}])
            c.update(job=str(uuid.uuid4()), error="", suggestion=None)
            c["sent"] = c["job"]
            return c["job"]
        self.turn = self.change(start)

    def interrupted(self):
        """A Stop asked of the agent since the last look."""
        def take(c):
            asked = bool(c.get("interrupt"))
            c["interrupt"] = False
            return asked
        return self.read().get("interrupt") and self.change(take)

    def stopped_tasks(self):
        """Background tasks the user stopped one by one since the last look, by task id."""
        def take(c):
            tasks, c["stopTasks"] = c.get("stopTasks") or [], []
            return tasks
        return self.change(take) if self.read().get("stopTasks") else []

    def mcp_requests(self):
        """What the MCP panel asked of the agent since the last look."""
        def take(c):
            requests, c["mcpRequests"] = c.get("mcpRequests") or [], []
            return requests
        return self.change(take) if self.read().get("mcpRequests") else []

    def idle(self, busy):
        """Whether the process has had nothing to do for long enough to go."""
        if busy or self.turn is not None or self.read()["approval"]:
            self.quiet = time.monotonic()
            return False
        return time.monotonic() - self.quiet > IDLE_LIMIT


def worker(db, key, lease):
    # Wait until the sender commits its reservation.
    with transaction(db):
        pass
    port = Port(db, key, lease)
    try:
        # A session ends when idle for long enough; "respawn" restarts the process (an option it can't change live).
        while True:
            chat = port.read()
            session = providers.codex_session if chat["agent"] == "codex" else providers.claude_session
            if session(chat, port) != "respawn":
                break
        port.change(release)
    except InterruptedError:
        pass
    except Exception as exc:
        with transaction(db):
            chat = read(db, key)
            if (chat.get("worker") or {}).get("id") == lease:
                release(chat)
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
    # A worker keeps the code it started with: after an update, the next turn gets a current one (the session
    # resumes), unless background tasks would end with it.
    worker = chat.get("worker")
    if worker and worker.get("version") not in (None, code_version()) and not chat.get("background"):
        requests = chat.get("mcpRequests") or []
        release(chat)
        chat["mcpRequests"] = requests
    chat.update(options=options, error="", job=str(uuid.uuid4()), suggestion=None)
    append_turn(chat, message)
    ensure_worker(chat)


def running(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def ensure_worker(chat):
    """The chat's agent process takes the new turn; without a live one, a detached worker starts it."""
    current = chat.get("worker")
    if current and running(current["pid"]):
        return
    lease = str(uuid.uuid4())
    proc = subprocess.Popen([sys.executable,__file__,"worker",chat["id"],lease],
                            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                            start_new_session=True)
    chat.update(worker={"id":lease, "pid":proc.pid, "version":code_version()}, sent=None, interrupt=False,
                stopTasks=[], background=[])
    chat.pop("pid", None)


WORKER_CODE = ("bridge.py", "providers.py", "store.py", "history.py")


def code_version():
    """The worker code as it is now: a worker keeps running the code it started with."""
    digest = hashlib.sha1()
    for name in WORKER_CODE:
        digest.update((Path(__file__).parent / name).read_bytes())
    return digest.hexdigest()[:12]


MCP_STALE = "This chat's agent started before an update. The MCP list loads once it has nothing running."


def refresh_worker(chat):
    """A worker started on older code may not serve the MCP panel's requests: once it has nothing running, a
    current one replaces it (the agent session resumes). Whether the chat changed."""
    worker = chat.get("worker")
    if not chat.get("mcpRequests") or not worker or not running(worker["pid"]) or worker.get("version") == code_version():
        return False
    mcp = chat.get("mcp") or {}
    if chat["job"] or chat.get("background") or chat.get("approval"):
        if mcp.get("notice") == MCP_STALE:
            return False
        chat["mcp"] = dict(mcp, notice=MCP_STALE)
        return True
    requests = chat["mcpRequests"]
    release(chat)
    chat["mcpRequests"] = requests
    if chat.get("mcp"):
        chat["mcp"].pop("notice", None)
    ensure_worker(chat)
    return True


def working_dir(path, chat):
    """The folder `/add-dir` names, checked as Claude Code does: it must exist, be a folder, and not already be
    within the chat's folder or one added before."""
    path = path.strip().strip("\"'")
    if not path:
        raise ValueError("Usage: /add-dir <path>")
    try:
        folder = Path(path).expanduser()
    except RuntimeError:
        raise ValueError(f"Path {path} was not found.")
    folder =(Path(chat["cwd"]) / folder if not folder.is_absolute() else folder).resolve()
    if not folder.exists():
        raise ValueError(f"Path {folder} was not found.")
    if not folder.is_dir():
        raise ValueError(f"{folder} is not a directory. Did you mean to add the parent directory {folder.parent}?")
    for root in [chat["cwd"], *(chat.get("dirs") or [])]:
        root = Path(root).resolve()
        if folder == root or root in folder.parents:
            raise ValueError(f"{folder} is already accessible within the existing working directory {root}.")
    return str(folder)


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
    """Files copied in Finder, as their own paths; otherwise the clipboard image, saved as a PNG."""
    path = ROOT / (str(uuid.uuid4()) + ".png")
    script = """ObjC.import('AppKit');function run(args) {
      const board = $.NSPasteboard.generalPasteboard;
      const urls = board.readObjectsForClassesOptions($([$.NSURL]), $({NSPasteboardURLReadingFileURLsOnlyKey: true}));
      if (!urls.isNil() && urls.count) {
        const paths = [];
        for (let i = 0; i < urls.count; i++) paths.push(urls.objectAtIndex(i).path.js);
        return JSON.stringify(paths);
      }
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
    if result.stdout.strip():
        return [{"path":p} for p in json.loads(result.stdout) if os.path.isfile(p)]
    try:
        saved = attachment(path, ".png")
        return [{"path":saved, "name":"Pasted image.png"}]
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
    for value in message["images"]:
        path = Path(value)
        suffix = path.suffix.lower()
        if not path.is_file():
            raise ValueError(f"Cannot attach {path.name}: not a file.")
        size = path.stat().st_size
        # A pasted image is saved under a hash; the app's data folder holds the copies.
        label = names.get(value) or ("Pasted image" + suffix if ROOT in path.parents else path.name)
        if providers.native_type(path):
            if suffix == ".pdf" and size > 32 * 1024 * 1024:
                raise ValueError(f"Cannot attach {label}: PDFs go up to 32 MB.")
            images.append(attachment(path, suffix))
        elif size <= 256 * 1024 and (content := text_content(path)) is not None:
            # Text (SVG markup too: models take no SVG as an image) goes in the prompt.
            message.setdefault("fileContents", {})[label] = content
            images.append(attachment(path, suffix))
        else:
            # Other binaries: the agent reads them from where they are with its own tools.
            images.append(str(path))
        labels.append(label)
    for value in message["files"]:
        path = (Path(cwd) / value).resolve()
        if os.path.commonpath([cwd, str(path)]) != cwd or not path.is_file():
            raise ValueError("Choose a file inside this project.")
        # Larger and binary files are referenced by path for the agent's file tools.
        if path.stat().st_size <= 256 * 1024 and (content := text_content(path)) is not None:
            message.setdefault("fileContents", {})[value] = content
    message["images"] = images
    message["imageNames"] = labels


def text_content(path):
    try:
        content = path.read_text()
    except UnicodeDecodeError:
        return None
    return None if "\0" in content else content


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
                    release(stale)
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
                            dirs=list(original.get("dirs") or []),
                            messages=original["messages"][:p["fork"]["index"]+1])
            assign(db, slot, chat)
        elif action == "resume":
            # Resolve and reserve before displacing the current chat (one transaction).
            if (chat["job"] or chat.get("background")) and not p.get("confirmed"):
                return {"confirmation": True}
            next_chat = import_chat(db, cwd, p["id"])
            release(chat)
            save(db, chat)
            assign(db, slot, next_chat)
            chat = next_chat
        elif action == "clear":
            # The old chat stays in history (resumable); this tab gets a blank one.
            next_chat = fresh(cwd, chat["agent"])
            next_chat["options"] = chat["options"]
            next_chat["dirs"] = chat.get("dirs") or []
            release(chat)
            save(db, chat)
            assign(db, slot, next_chat)
            chat = next_chat
        elif action == "close":
            release(chat)
            db.execute("DELETE FROM tabs WHERE slot=?", (slot,))
        elif action == "title":
            chat["title"] = p["title"]
            # Only a rename made in the tab bar comes this way: it stops the title following the agent's.
            chat["manualTitle"] = True
        elif action == "add_dir":
            if not chat["messages"] and not chat["native"]:
                chat["agent"] = p["agent"]
            if chat["agent"] != "claude":
                raise ValueError("/add-dir is only available with Claude.")
            # The agent process starts again with the folder on its next turn (the session resumes).
            chat["dirs"] = [*(chat.get("dirs") or []), working_dir(p["path"], chat)]
        elif action == "stop" and p.get("task"):
            # One background task, from its drawer: the turn (if any) goes on.
            if chat.get("worker"):
                chat["stopTasks"] = [*(chat.get("stopTasks") or []), p["task"]]
        elif action == "stop":
            # The turn ends here at once; a live agent process is asked to interrupt it, or, with no turn running,
            # to end the background tasks it left running.
            stop(chat)
            if chat.get("worker"):
                chat["interrupt"] = True
        elif action == "mcp":
            # The chat's agent process carries it out (a new one starts if none is up), so a change applies to the
            # live session. Before the first message the agent is still the composer's choice.
            if p["op"] not in MCP_OPS:
                raise ValueError("Unknown MCP action")
            if not chat["messages"] and not chat["native"]:
                chat["agent"] = p["agent"]
            request = {"id": str(uuid.uuid4()), "op": p["op"]}
            if p.get("name"):
                request["name"] = str(p["name"])
            if p["op"] == "toggle":
                request["enabled"] = p.get("enabled") is True
            chat["mcpRequests"] = [*(chat.get("mcpRequests") or []), request]
            if not refresh_worker(chat):
                ensure_worker(chat)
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
                    # The agent process holds the old conversation: a new one starts at this boundary.
                    release(chat)
                if not chat["messages"] and not chat["native"]:
                    chat["agent"] = p["agent"]
                start_turn(chat, message, p["options"])
        elif action == "tool":
            tool = chat["messages"][p["msg"]]["tools"][p["id"]]
            return {field: tool.get(field) for field in LAZY_FIELDS}
        elif action == "output":
            # A background command's output so far: the tail of the file its launch result names.
            tool = chat["messages"][p["msg"]]["tools"][p["id"]]
            return background_output(tool)
        elif action == "state":
            if retitle(chat):
                save(db, chat)
            # The MCP panel's requests may wait for an outdated worker's turn to end.
            if refresh_worker(chat):
                save(db, chat)
                return chat
            pid = (chat.get("worker") or {}).get("pid") or (chat["job"] and chat.get("pid"))
            if not pid or running(pid):
                return chat
            busy = chat["job"]
            release(chat)
            if busy:
                chat["error"] = "The agent process ended unexpectedly."

        else:
            raise ValueError("Unknown action")
        save(db, chat)
        return None if action == "close" else chat


MCP_OPS = ("list", "toggle", "auth", "reconnect")
LAZY_FIELDS = ("content", "aggregatedOutput")
LAZY_OUTPUT = 4000
PREVIEW_LINES = 14
OUTPUT_TAIL = 64000
OUTPUT_FILE = re.compile(r"Output is being written to: (\S+?)\.?(?=\s|$)")


def flat_text(value):
    if isinstance(value, list):
        return "\n".join(b if isinstance(b, str) else b["text"] if isinstance(b, dict) and isinstance(b.get("text"), str)
                         else json.dumps(b) for b in value)
    return value if isinstance(value, str) else ""


def background_output(tool):
    """{text, size, path} of a background command's output file; text is its last OUTPUT_TAIL bytes."""
    found = OUTPUT_FILE.search(flat_text(tool.get("content")))
    if not found:
        return {"text": "", "size": 0, "path": None}
    path = found.group(1)
    try:
        with open(path, "rb") as f:
            size = f.seek(0, os.SEEK_END)
            f.seek(max(0, size - OUTPUT_TAIL))
            data = f.read()
    except OSError:
        return {"text": "", "size": 0, "path": path}
    text = data.decode("utf-8", "replace")
    # Cut mid-file: start at a whole line.
    if size > OUTPUT_TAIL and "\n" in text:
        text = text.split("\n", 1)[1]
    return {"text": text, "size": size, "path": path}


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
                value = flat_text(value)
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
