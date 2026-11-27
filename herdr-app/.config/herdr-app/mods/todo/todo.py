#!/usr/bin/env python3
"""Project tasks shared by Herdr and agents. See README.md for the CLI."""
import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import uuid


class Conflict(ValueError):
    pass


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def project(folder):
    folder = Path(folder).expanduser().resolve(strict=True)
    result = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                            cwd=folder, capture_output=True, text=True)
    if result.returncode == 0:
        common = Path(result.stdout.strip())
        if common.name == ".git":
            return str(common.parent)
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=folder,
                             capture_output=True, text=True)
        if top.returncode == 0:
            return str(Path(top.stdout.strip()).resolve())
    return str(folder)


def data_dir():
    return Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local/share"))) / "herdr-app/todos"


def list_path(folder):
    slug = re.sub(r"[^A-Za-z0-9]+", "-", folder).strip("-")[-100:] or "project"
    return data_dir() / f"{slug}-{digest(folder)[:12]}.md"


def read(path):
    try:
        with path.open(newline="") as stream:
            return stream.read()
    except FileNotFoundError:
        return ""


def atomic_write(path, text, expected):
    if read(path) != expected:
        raise Conflict(f"{path.name} changed externally; reload and try again")
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    fd, temp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", newline="") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temp, mode)
        if read(path) != expected:
            raise Conflict(f"{path.name} changed externally; reload and try again")
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


@contextlib.contextmanager
def lock(folder):
    path = list_path(folder).with_suffix(".lock")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


ITEM = re.compile(r"^- \[([ xX])\] (.*)$")
META = re.compile(r"\s*<!-- (id|due|done): (.*?) -->")


class Document:
    def __init__(self, folder, raw):
        self.folder, self.raw = folder, raw
        self.lines = raw.splitlines(keepends=True)

    def items(self):
        items, occurrences = [], {}
        for i, line in enumerate(self.lines):
            match = ITEM.match(line.rstrip("\r\n"))
            if not match:
                continue
            metadata = dict(META.findall(match[2]))
            text = META.sub("", match[2]).strip()
            occurrences[text] = occurrences.get(text, 0) + 1
            identity = metadata.get("id") or digest(f"{text}:{occurrences[text]}")[:24]
            items.append(dict(id=identity, text=text, done=match[1].lower() == "x",
                              due=metadata.get("due"), doneOn=metadata.get("done"), line=i))
        return items

    def options(self):
        return {key: (re.search(rf"^<!-- {key}: (on|off) -->$", "".join(self.lines), re.M)[1] == "on"
                      if re.search(rf"^<!-- {key}: (on|off) -->$", "".join(self.lines), re.M) else default)
                for key, default in [("log", True), ("sync", False)]}

    def option(self, key, value):
        if key not in ("log", "sync") or not isinstance(value, bool):
            raise ValueError("Expected log/sync and a boolean value")
        self.lines = [line for line in self.lines if not re.match(rf"^<!-- {key}: (on|off) -->", line)]
        self.lines.insert(0, f"<!-- {key}: {'on' if value else 'off'} -->\n")

    def find(self, target):
        items = self.items()
        matches = [item for item in items if item["id"] == target or item["text"] == target]
        if not matches and str(target).isdigit() and 1 <= int(target) <= len(items):
            matches = [items[int(target) - 1]]
        if len(matches) != 1:
            raise ValueError(f"Task {target!r} is missing or ambiguous; use its ID")
        return matches[0]

    def put(self, item):
        line = f"- [{'x' if item['done'] else ' '}] {item['text']} <!-- id: {item['id']} -->"
        if item.get("due"):
            line += f" <!-- due: {item['due']} -->"
        if item.get("doneOn"):
            line += f" <!-- done: {item['doneOn']} -->"
        if "line" in item:
            end = "\r\n" if self.lines[item["line"]].endswith("\r\n") else "\n"
            self.lines[item["line"]] = line + end
        else:
            if self.lines and not self.lines[-1].endswith("\n"):
                self.lines[-1] += "\n"
            self.lines.append(line + "\n")

    def serialize(self):
        lines = self.lines
        if not any(line.startswith("<!-- folder: ") for line in lines):
            lines = [f"<!-- folder: {self.folder} -->\n"] + lines
        return "".join(lines)


def clean_text(text):
    text = " ".join(str(text).split()).strip()
    if not text or "<!--" in text or "-->" in text:
        raise ValueError("Task text must be nonempty and cannot contain HTML comments")
    return text


def valid_due(value):
    if value is None or value == "":
        return None
    for fmt in ("%Y-%m-%d", "%Y-%m-%d %H:%M"):
        try:
            dt.datetime.strptime(value, fmt)
            return value
        except ValueError:
            pass
    raise ValueError("Due date must be YYYY-MM-DD or YYYY-MM-DD HH:MM")


def todo_file(folder):
    for name in ("TODO.md", "todo.md", "Todo.md", "TODO", "TODO.txt", "docs/TODO.md"):
        path = Path(folder) / name
        if path.is_file():
            return path
    return Path(folder) / "TODO.md"


def markdown_rows(raw):
    rows, fence = [], None
    for i, line in enumerate(raw.splitlines(keepends=True)):
        stripped = line.lstrip()
        marker = re.match(r"(`{3,}|~{3,})", stripped)
        if marker:
            if fence is None:
                fence = marker[1][0]
            elif marker[1][0] == fence:
                fence = None
            continue
        if fence:
            continue
        m = re.match(r"^(\s*(?:[-*+]|\d+[.)])\s+)(?:\[([ xX])\]\s+)?(.+?)(\r?\n)?$", line)
        if m:
            text, done = m[3], m[2] is not None and m[2].lower() == "x"
            if m[2] is None and text.startswith("~~") and text.endswith("~~"):
                text, done = text[2:-2], True
            rows.append(dict(line=i, prefix=m[1], box=m[2], text=text, done=done, end=m[4] or ""))
    return rows


def sync_markdown(raw, changes):
    lines = raw.splitlines(keepends=True)
    for action, old, new in changes:
        rows = markdown_rows("".join(lines))
        matches = [r for r in rows if r["text"] == old]
        if len(matches) > 1:
            raise ValueError(f"TODO.md has multiple copies of {old!r}; resolve them before syncing")
        row = matches[0] if matches else None
        if action == "add" and not row:
            if lines and not lines[-1].endswith("\n"):
                lines[-1] += "\n"
            lines.append(f"- [ ] {new}\n")
        elif row and action == "delete":
            del lines[row["line"]]
        elif row and action in ("edit", "done", "undo"):
            text = new if action == "edit" else row["text"]
            done = action == "done" if action != "edit" else row["done"]
            body = f"[{'x' if done else ' '}] {text}" if row["box"] is not None else (f"~~{text}~~" if done else text)
            lines[row["line"]] = row["prefix"] + body + row["end"]
    return "".join(lines)


def snapshot(folder):
    projects = []
    current_path = list_path(folder)
    for path in sorted(set(data_dir().glob("*.md")) | {current_path}):
        raw = read(path)
        match = re.search(r"^<!-- folder: (.*) -->$", raw, re.M)
        root = match[1] if match else (folder if path == current_path else None)
        if not root:
            raise ValueError(f"Missing folder metadata in {path.name}")
        doc = Document(root, raw)
        projects.append(dict(folder=root, name=Path(root).name, revision=digest(raw),
                             items=doc.items(), opts=doc.options()))
    doc = next(p for p in projects if p["folder"] == folder)
    path = todo_file(folder)
    raw = read(path)
    rows = markdown_rows(raw)
    boxes = any(row["box"] is not None for row in rows)
    known = {item["text"] for item in doc["items"]}
    suggestions = list(dict.fromkeys(row["text"] for row in rows if not row["done"] and
                                    (not boxes or row["box"] is not None) and row["text"] not in known))
    return dict(folder=folder, directory=str(data_dir()), projects=projects,
                file=str(path), fileRevision=digest(raw), suggestions=suggestions)


def apply(folder, request):
    with lock(folder):
        path = list_path(folder)
        raw = read(path)
        if request.get("expected", digest(raw)) != digest(raw):
            raise Conflict("Tasks changed externally; reloaded. Retry your action.")
        doc, changes = Document(folder, raw), []
        md_path = todo_file(folder)
        md_raw = read(md_path)
        for op in request["ops"]:
            action = op["op"]
            if action == "option":
                doc.option(op["key"], op["value"])
            elif action in ("add", "import"):
                text = clean_text(op["text"])
                if action == "import" and (request.get("fileRevision") != digest(md_raw) or
                        text not in [row["text"] for row in markdown_rows(md_raw) if not row["done"]]):
                    raise Conflict("TODO.md changed; reload before importing")
                if any(item["text"] == text for item in doc.items()):
                    raise ValueError("That task is already on the list")
                doc.put(dict(id=uuid.uuid4().hex, text=text, done=False, due=valid_due(op.get("due"))))
                if action == "add":
                    changes.append(("add", text, text))
            elif action == "drop-suggestion":
                if request.get("fileRevision") != digest(md_raw):
                    raise Conflict("TODO.md changed; reload before deleting")
                changes.append(("delete", clean_text(op["text"]), None))
            elif action == "clear":
                for item in reversed(doc.items()):
                    if item["done"]:
                        del doc.lines[item["line"]]
            else:
                item = doc.find(op["id"])
                old = item["text"]
                if action in ("toggle", "done", "undo"):
                    item["done"] = not item["done"] if action == "toggle" else action == "done"
                    item["doneOn"] = dt.datetime.now().strftime("%Y-%m-%d %H:%M") if item["done"] else None
                    changes.append(("done" if item["done"] else "undo", old, None))
                    doc.put(item)
                elif action == "edit":
                    item["text"] = clean_text(op["text"])
                    if "due" in op:
                        item["due"] = valid_due(op["due"])
                    doc.put(item)
                    changes.append(("edit", old, item["text"]))
                elif action == "delete":
                    del doc.lines[item["line"]]
                    changes.append(("delete", old, None))
                else:
                    raise ValueError(f"Unknown operation: {action}")
        sync = doc.options()["sync"]
        md_changes = changes if sync else [c for c in changes if any(o["op"] == "drop-suggestion" and o["text"] == c[1] for o in request["ops"])]
        md_next = sync_markdown(md_raw, md_changes)
        if read(path) != raw or read(md_path) != md_raw:
            raise Conflict("Files changed externally; reload and try again")
        next_raw = doc.serialize()
        # Validate both files before writing; surface a partial write rather than hiding it.
        atomic_write(path, next_raw, raw)
        if md_next != md_raw:
            try:
                atomic_write(md_path, md_next, md_raw)
            except Exception as error:
                raise ValueError(f"Tasks saved, but TODO.md sync failed: {error}") from error
    return snapshot(folder)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-p", "--project", default=os.getcwd())
    parser.add_argument("--json", action="store_true")
    parser.add_argument("command", nargs="?", default="list",
                        choices=["list", "ls", "all", "snapshot", "apply", "add", "done", "undo", "edit", "rm", "clear", "log", "sync"])
    parser.add_argument("args", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    folder = project(args.project)
    command, rest = args.command, args.args
    raw = read(list_path(folder))
    doc = Document(folder, raw)
    if command in ("log", "sync") and not rest:
        print(f"{command}: {'on' if doc.options()[command] else 'off'}")
        return
    if command in ("snapshot", "all", "list", "ls"):
        result = snapshot(folder)
    else:
        if command == "apply":
            request = json.loads(rest[0])
        else:
            op = dict(op={"rm": "delete"}.get(command, command))
            if command in ("log", "sync"):
                if rest not in (["on"], ["off"]):
                    raise ValueError(f"usage: todo {command} on|off")
                op = dict(op="option", key=command, value=rest[0] == "on")
            elif command in ("add", "edit"):
                if command == "edit":
                    op["id"] = rest.pop(0)
                if "--due" in rest:
                    i = rest.index("--due")
                    op["due"] = rest[i + 1]
                    del rest[i:i + 2]
                op["text"] = " ".join(rest)
            elif command in ("done", "undo", "rm"):
                op["id"] = " ".join(rest)
            request = dict(ops=[op])
        result = apply(folder, request)
    if args.json:
        print(json.dumps(result))
    else:
        for p in result["projects"]:
            if command != "all" and p["folder"] != folder:
                continue
            print(p["folder"])
            for i, item in enumerate(p["items"], 1):
                due = f" (due {item['due']})" if item["due"] else ""
                print(f"{i:3}. [{'x' if item['done'] else ' '}] {item['text']}{due}  [{item['id']}]")
            if not p["items"]:
                print("No to-dos yet")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, IndexError, KeyError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(3 if isinstance(error, Conflict) else 1)
