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
        CREATE TABLE IF NOT EXISTS search_cache(path TEXT PRIMARY KEY, stamp INTEGER, title TEXT, body TEXT);
        CREATE TABLE IF NOT EXISTS hosts(slot TEXT PRIMARY KEY, tab TEXT);
        CREATE TABLE IF NOT EXISTS bindings(slot TEXT PRIMARY KEY, chat TEXT);
        CREATE TABLE IF NOT EXISTS tabs(slot TEXT PRIMARY KEY, chat TEXT UNIQUE);
    """)
    return db


def fresh(cwd, agent):
    return dict(id=str(uuid.uuid4()), cwd=cwd, agent=agent, native=None, title="Chat",
                messages=[], queue=[], job=None, approval=None, error="", options={})


def save(db, chat):
    db.execute("INSERT OR REPLACE INTO chats VALUES(?,?,?,?)",
               (chat["id"], chat["cwd"], json.dumps(chat), time.time()))


def read(db, key):
    row = db.execute("SELECT data FROM chats WHERE id=?", (key,)).fetchone()
    if not row:
        raise ValueError("Conversation no longer exists.")
    return json.loads(row[0])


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
    finish(chat)
    if chat["messages"]:
        chat["messages"][-1].pop("status", None)
