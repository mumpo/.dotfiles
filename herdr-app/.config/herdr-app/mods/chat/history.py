"""Read native CLI histories without changing the agents' files."""
import json
import os
import sqlite3
from pathlib import Path

CODEX = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
CLAUDE = Path(os.environ.get("CLAUDE_CONFIG_DIR", Path.home() / ".claude"))


def records(path):
    try:
        with path.open() as stream:
            for line in stream:
                try:
                    yield json.loads(line)
                except ValueError:
                    continue
    except (OSError, UnicodeError):
        return


def all_native_files():
    """Every session of every folder, with the folder each ran in (codex: from its thread row)."""
    databases = sorted(CODEX.glob("state_*.sqlite"), reverse=True)
    if databases:
        db = sqlite3.connect(databases[0].as_uri() + "?mode=ro", uri=True)
        try:
            for sid, path, title, cwd in db.execute(
                "SELECT id,rollout_path,title,cwd FROM threads WHERE archived=0 ORDER BY updated_at DESC"
            ):
                yield "codex", sid, Path(path), title, cwd
        finally:
            db.close()
    for path in (CLAUDE / "projects").glob("*/*.jsonl"):
        yield "claude", path.stem, path, "", None


TITLE_TAIL = 256 * 1024


def claude_title(session):
    """The latest title Claude Code gave a session: its generated one, or a /rename (whichever came last).
    Only the end of the transcript is read: the title is rewritten as the conversation goes on."""
    for path in (CLAUDE / "projects").glob(f"*/{session}.jsonl"):
        try:
            with path.open("rb") as stream:
                stream.seek(0, os.SEEK_END)
                stream.seek(max(0, stream.tell() - TITLE_TAIL))
                lines = stream.read().decode("utf-8", "ignore").split("\n")
        except OSError:
            continue
        for line in reversed(lines):
            if '"ai-title"' not in line and '"custom-title"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            title = entry.get("customTitle") if entry.get("type") == "custom-title" else entry.get("aiTitle")
            if title:
                return " ".join(title.split())
    return ""


def transcript(agent, path, cwd, info=None):
    """Messages and title of a native transcript. `cwd=None` accepts any folder; `info` receives the one found."""
    messages = []
    title = ""
    turn = session = None
    for entry in records(path):
        kind = entry.get("type")
        if agent == "codex":
            data = entry.get("payload", {})
            if kind == "session_meta":
                session = data.get("id")
            elif kind == "turn_context" or (kind == "event_msg" and data.get("type") == "task_started"):
                turn = data.get("turn_id", turn)
            if kind != "event_msg" or data.get("type") not in ("user_message", "agent_message"):
                continue
            role = "user" if data["type"] == "user_message" else "assistant"
            body = data.get("message", "")
        else:
            if info is not None and entry.get("cwd"):
                info.setdefault("cwd", entry["cwd"])
            if cwd is not None and entry.get("cwd") and os.path.realpath(entry["cwd"]) != cwd:
                return [], ""
            if kind == "custom-title":
                title = entry.get("customTitle", "")
            if kind not in ("user", "assistant") or entry.get("isMeta") or entry.get("isSidechain"):
                continue
            role = kind
            session, turn = entry.get("sessionId"), entry.get("uuid")
            body = entry.get("message", {}).get("content", "")
            if isinstance(body, list):
                body = "\n".join(b.get("text", "") for b in body if b.get("type") == "text")
        if body:
            message = {"role": role, "text": body}
            if role == "assistant" and session and turn:
                message["checkpoint"] = {"session":session, "turn":turn}
            messages.append(message)
    return messages, title


def native_commands(agent, cwd):
    roots = [Path(cwd) / ".claude", CLAUDE] if agent == "claude" else [Path(cwd) / ".agents", CODEX, Path.home() / ".agents"]
    commands = {}
    for root in roots:
        for path in (root / "skills").glob("*/SKILL.md"):
            commands.setdefault(path.parent.name, str(path.absolute()))
        if agent == "claude":
            for path in (root / "commands").rglob("*.md"):
                name = ":".join(path.relative_to(root / "commands").with_suffix("").parts)
                commands.setdefault(name, str(path))
    return commands


def models():
    try:
        items = json.loads((CODEX / "models_cache.json").read_text())["models"]
        return {m["slug"]: [e["effort"] for e in m.get("supported_reasoning_levels", [])]
                for m in items if m.get("visibility") != "hide"}
    except (KeyError, OSError, ValueError):
        return {}
