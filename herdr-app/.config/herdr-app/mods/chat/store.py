import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(os.environ.get("HERDR_CHAT_DATA", Path.home() / "Library/Application Support/Herdr/chat"))


def connect():
    os.umask(0o077)
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(ROOT / "sessions.sqlite", timeout=10)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, cwd TEXT, data TEXT, updated REAL);
        CREATE TABLE IF NOT EXISTS sessions_cache(path TEXT PRIMARY KEY, stamp INTEGER, data TEXT);
        CREATE TABLE IF NOT EXISTS hosts(slot TEXT PRIMARY KEY, tab TEXT);
        CREATE TABLE IF NOT EXISTS bindings(slot TEXT PRIMARY KEY, chat TEXT);
        CREATE TABLE IF NOT EXISTS tabs(slot TEXT PRIMARY KEY, chat TEXT UNIQUE);
    """)
    return db


def fresh(cwd, agent):
    # `job`: the turn in flight. `worker`: the process serving the chat across turns ({id, pid}), `sent`: the last
    # turn it took. `interrupt`: a Stop for it to carry out; `stopTasks`: background tasks stopped one by one.
    # `background`: tasks the agent left running. `mcpRequests`: MCP panel ops for the worker to carry out;
    # `mcp`: what it last reported about the MCP servers ({servers, busy, auth, error}), kept as the panel's cache.
    return dict(id=str(uuid.uuid4()), cwd=cwd, agent=agent, native=None, title="Chat",
                messages=[], queue=[], job=None, approval=None, error="", options={},
                worker=None, sent=None, interrupt=False, stopTasks=[], background=[], suggestion=None,
                mcpRequests=[], mcp=None)


def save(db, chat):
    # The save time is the chat's rev: clients send the one they hold and get back only what changed.
    chat["rev"] = time.time()
    db.execute("INSERT OR REPLACE INTO chats VALUES(?,?,?,?)",
               (chat["id"], chat["cwd"], json.dumps(chat), chat["rev"]))


def read(db, key):
    row = db.execute("SELECT data, updated FROM chats WHERE id=?", (key,)).fetchone()
    if not row:
        raise ValueError("Conversation no longer exists.")
    # From the column, not the data: a worker started before an upgrade still writes it.
    return {**json.loads(row[0]), "rev": row[1]}


@contextmanager
def transaction(db):
    db.execute("BEGIN IMMEDIATE")
    with db:
        yield


def finish(chat):
    # Stamp the reply when its turn ends (a stopped or failed one included).
    last = chat["messages"][-1] if chat["messages"] else None
    if last and last["role"] == "assistant":
        last.setdefault("at", int(time.time() * 1000))


def stop(chat):
    chat.update(job=None, approval=None, queue=[])
    # A `!` run stopped before it ended keeps the output it had, marked as stopped.
    run = chat["messages"][-2] if len(chat["messages"]) > 1 else None
    if run and run["role"] == "shell" and "code" not in run:
        run.update(code=130, stopped=True)
    finish(chat)
    if chat["messages"]:
        chat["messages"][-1].pop("status", None)


def release(chat):
    """Ends the turn and lets the chat's agent process go: its worker sees the lease gone and exits."""
    stop(chat)
    chat.update(worker=None, sent=None, interrupt=False, stopTasks=[], background=[], suggestion=None, mcpRequests=[])
    # Nothing is in flight once the process is gone; the server list stays as the panel's cache.
    if chat.get("mcp"):
        chat["mcp"].update(busy={}, auth=None)
