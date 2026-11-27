import concurrent.futures
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("todo.py")
spec = importlib.util.spec_from_file_location("todo", SCRIPT)
todo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(todo)


class TasksTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="herdr-todo-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.folder = str(self.root / "project 'quotes' $(literal) & spaces")
        Path(self.folder).mkdir()
        self.env = patch.dict(os.environ, {"XDG_DATA_HOME": str(self.root / "data")})
        self.env.start()
        self.addCleanup(self.env.stop)

    def apply(self, *ops, **kwargs):
        return todo.apply(self.folder, dict(ops=list(ops), **kwargs))

    def current(self):
        return next(p for p in todo.snapshot(self.folder)["projects"] if p["folder"] == self.folder)

    def cli(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), "-p", self.folder, *args],
                              capture_output=True, text=True)

    def test_reads_and_log_checks_do_not_create_storage(self):
        self.assertEqual(self.cli("log").stdout, "log: on\n")
        self.assertEqual(self.cli("sync").stdout, "sync: off\n")
        self.assertEqual(todo.snapshot(self.folder)["suggestions"], [])
        self.assertFalse(todo.data_dir().exists())

    def test_cli_lifecycle_and_due_metadata(self):
        text = "Fix 'quoted' $value & `literal` <tag>"
        self.assertEqual(self.cli("add", "--due", "2027-02-03 14:30", text).returncode, 0)
        item = self.current()["items"][0]
        self.assertEqual(item["text"], text)
        self.assertEqual(self.cli("edit", item["id"], "renamed & checked").returncode, 0)
        self.assertEqual(self.cli("done", item["id"]).returncode, 0)
        changed = self.current()["items"][0]
        self.assertTrue(changed["done"])
        self.assertEqual(changed["due"], "2027-02-03 14:30")
        self.assertIsNotNone(changed["doneOn"])
        self.assertEqual(self.cli("undo", item["id"]).returncode, 0)
        self.assertIsNone(self.current()["items"][0]["doneOn"])
        self.assertEqual(self.cli("rm", item["id"]).returncode, 0)
        self.assertEqual(self.current()["items"], [])

    def test_sync_off_means_no_repo_writes_including_completion(self):
        path = Path(self.folder) / "TODO.md"
        original = "# Existing\n\n- [ ] Keep this\n"
        path.write_text(original)
        self.apply(dict(op="add", text="Keep this"))
        item = self.current()["items"][0]
        for op in (dict(op="done", id=item["id"]), dict(op="undo", id=item["id"]),
                   dict(op="edit", id=item["id"], text="New text"), dict(op="delete", id=item["id"])):
            self.apply(op)
            self.assertEqual(path.read_text(), original)

    def test_markdown_sync_preserves_other_content_and_line_endings(self):
        path = Path(self.folder) / "TODO.md"
        original = "# Keep header\r\n\r\n```md\r\n- [ ] Example\r\n```\r\n  * [ ] Fix **bug**\r\nOther prose\r\n"
        path.write_bytes(original.encode())
        self.apply(dict(op="option", key="sync", value=True), dict(op="add", text="Fix **bug**"))
        item = self.current()["items"][0]
        self.apply(dict(op="done", id=item["id"]))
        self.assertEqual(path.read_bytes().decode(), original.replace("* [ ] Fix", "* [x] Fix"))
        self.apply(dict(op="edit", id=item["id"], text="Fix **regression**"))
        self.apply(dict(op="undo", id=item["id"]))
        self.assertIn("  * [ ] Fix **regression**\r\n", path.read_bytes().decode())
        self.apply(dict(op="delete", id=item["id"]))
        self.assertEqual(path.read_bytes().decode(), original.replace("  * [ ] Fix **bug**\r\n", ""))

    def test_plain_bullets_sync_without_losing_formatting(self):
        raw = "# Tasks\n\n1. Fix it\n- Leave it\n"
        result = todo.sync_markdown(raw, [("done", "Fix it", None)])
        self.assertEqual(result, raw.replace("1. Fix it", "1. ~~Fix it~~"))
        self.assertEqual(todo.sync_markdown(result, [("undo", "Fix it", None)]), raw)

    def test_suggestions_import_and_explicit_delete_with_sync_off(self):
        path = Path(self.folder) / "TODO.md"
        path.write_text("# Tasks\n- [ ] Import me\n- [ ] Delete me\n- [x] Done\n```\n- [ ] Not a task\n```\n")
        snap = todo.snapshot(self.folder)
        self.assertEqual(snap["suggestions"], ["Import me", "Delete me"])
        self.apply(dict(op="import", text="Import me"), fileRevision=snap["fileRevision"])
        self.assertIn("- [ ] Import me", path.read_text())
        self.apply(dict(op="drop-suggestion", text="Delete me"), fileRevision=snap["fileRevision"])
        self.assertNotIn("Delete me", path.read_text())
        self.assertEqual(todo.snapshot(self.folder)["suggestions"], [])

    def test_stale_list_and_stale_todo_edits_are_rejected(self):
        stale = self.current()["revision"]
        self.apply(dict(op="add", text="External task"))
        with self.assertRaises(todo.Conflict):
            self.apply(dict(op="add", text="Would overwrite"), expected=stale)
        self.assertEqual([i["text"] for i in self.current()["items"]], ["External task"])
        path = Path(self.folder) / "TODO.md"
        path.write_text("- [ ] Original\n")
        snap = todo.snapshot(self.folder)
        path.write_text("- [ ] Changed externally\n")
        with self.assertRaises(todo.Conflict):
            self.apply(dict(op="drop-suggestion", text="Original"), fileRevision=snap["fileRevision"])
        self.assertEqual(path.read_text(), "- [ ] Changed externally\n")

    def test_concurrent_cli_adds_do_not_lose_updates(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda n: self.cli("add", f"task {n}"), range(12)))
        self.assertTrue(all(r.returncode == 0 for r in results), [r.stderr for r in results])
        self.assertEqual(len(self.current()["items"]), 12)
        self.assertEqual(len({i["id"] for i in self.current()["items"]}), 12)

    def test_external_metadata_and_task_ids_survive(self):
        path = todo.list_path(self.folder)
        path.parent.mkdir(parents=True)
        path.write_text(f"<!-- folder: {self.folder} -->\n<!-- custom: keep -->\n# Notes\n- [ ] External task <!-- due: 2027-01-02 -->\n")
        item = self.current()["items"][0]
        self.apply(dict(op="done", id=item["id"]))
        self.assertEqual(self.current()["items"][0]["id"], item["id"])
        self.assertIn("<!-- custom: keep -->\n# Notes\n", path.read_text())
        self.assertEqual(self.current()["items"][0]["due"], "2027-01-02")

    def test_worktrees_and_subdirectories_share_main_checkout(self):
        def git(*args):
            subprocess.run(["git", "-C", self.folder, *args], check=True, capture_output=True)
        git("init")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init")
        worktree = self.root / "worktree"
        git("worktree", "add", "-b", "test", str(worktree))
        (worktree / "sub").mkdir()
        self.assertEqual(todo.project(str(worktree / "sub")), self.folder)
        self.assertEqual(todo.project(self.folder), self.folder)

    def test_validation_precedes_writes(self):
        for op in (dict(op="add", text=""), dict(op="add", text="Bad <!-- id: injected -->"),
                   dict(op="add", text="Bad due", due="2027-02-30")):
            with self.assertRaises(ValueError):
                self.apply(op)
        self.assertFalse(todo.list_path(self.folder).exists())

    def test_claude_hook_respects_payload_cwd_log_toggle_and_missing_helper(self):
        config = self.root / "config"
        script = config / "herdr-app/mods/todo/todo.py"
        script.parent.mkdir(parents=True)
        script.symlink_to(SCRIPT.resolve())
        hook = SCRIPT.parents[5] / "claude/.claude/hooks/herdr-todo.sh"
        env = {**os.environ, "XDG_CONFIG_HOME": str(config)}
        def call():
            return subprocess.run(["sh", str(hook)], input=json.dumps({"cwd": self.folder}),
                                  capture_output=True, text=True, env=env)
        self.assertIn("request logging is on", call().stdout)
        self.assertFalse(todo.data_dir().exists())
        self.cli("log", "off")
        self.assertEqual(call().stdout, "")
        self.cli("log", "on")
        self.assertIn("request logging is on", call().stdout)
        script.unlink()
        self.assertEqual(call().stdout, "")


if __name__ == "__main__":
    unittest.main()
