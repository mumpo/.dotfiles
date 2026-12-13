"""Regression cases for native protocol events and Herdr tab/session lifetimes."""
import json
import os
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import bridge
import history
import providers
import store


class Sessions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for module, name, path in [(store, "ROOT", self.root / "data"), (history,"CODEX",self.root/"codex"),
                                   (history,"CLAUDE", self.root/"claude")]:
            mock = patch.object(module, name, path)
            mock.start()
            self.addCleanup(mock.stop)
        self.db = store.connect()
        self.addCleanup(self.db.close)
        self.call("open")

    def call(self, action, slot="a", **args):
        return bridge.dispatch(self.db, action, dict(cwd=str(self.root),slot=slot,agent="codex",**args))

    def test_clear_starts_blank_chat_and_keeps_old_one_in_history(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            old = self.call("send", text="remember me", options={"model": "x"})
        new = self.call("clear")
        self.assertNotEqual(new["id"], old["id"])
        self.assertEqual(new["messages"], [])
        self.assertEqual(new["options"], {"model": "x"})
        self.assertIsNone(store.read(self.db, old["id"])["job"])
        self.assertEqual(self.call("state")["id"], new["id"])
        self.assertEqual(self.call("sessions", scope="project", query="remember")[0]["id"], old["id"])

    def test_resume_replaces_only_after_confirmation(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            a = self.call("send", text="one", options={})
            self.call("send", text="two", options={})
            self.call("open", slot="b")
            b = self.call("send", slot="b", text="other", options={})
            self.call("close", slot="b")
        self.assertEqual([r["id"] for r in self.call("sessions", scope="project", query="other")], [b["id"]])
        self.assertEqual(self.call("sessions", scope="project", query="one"), [])
        self.assertEqual(self.call("resume", id=b["id"]), {"confirmation": True})
        self.assertEqual(len(self.call("state")["queue"]), 1)
        self.assertEqual(self.call("resume", id=b["id"], confirmed=True)["id"], b["id"])
        old = store.read(self.db, a["id"])
        self.assertIsNone(old["job"])
        self.assertEqual(old["queue"], [])
        self.assertEqual(self.call("sessions", scope="project", query="one")[0]["id"], a["id"])

    def test_fork_and_edit_are_independent(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            a = self.call("send", text="original", options={})
            self.call("stop")
            b = self.call("open", slot="b", fork={"id":a["id"], "index":0})
            self.assertNotEqual(a["id"], b["id"])
            edit = self.call("send", slot="b", text="revision", edit=0, options={})
        self.assertEqual(edit["id"], b["id"])
        self.assertEqual(edit["messages"][0]["text"], "revision")
        self.assertEqual(self.call("state")["messages"][0]["text"], "original")
        self.call("close", slot="b")
        self.assertEqual(self.call("open", slot="b")["id"], b["id"])

    def test_attachments_survive_queued_turn(self):
        file = self.root / "example.txt"
        file.write_text("original content")
        image = self.root / "drop.png"
        image.write_bytes(b"sample image bytes")
        with patch.object(bridge, "ROOT", self.root / "data"), patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            c = self.call("send", text="Review these", files=[file.name], images=[str(image)], options={})
        file.write_text("later content")
        image.unlink()
        prompt, images = providers.prompt(c)
        self.assertIn("original content", prompt)
        self.assertNotIn("later content", prompt)
        self.assertEqual(Path(images[0]).read_bytes(), b"sample image bytes")

    def test_missing_attachment_keeps_current_thread(self):
        with self.assertRaises(ValueError):
            self.call("send", text="review", files=["../outside.md"], options={})
        self.assertEqual(self.call("state")["messages"], [])

    def test_close_cancels_active_job_and_keeps_history(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            sent = self.call("send", text="active prompt", options={})
            self.call("send", text="queued prompt", options={})
        self.call("close")
        chat = store.read(self.db, sent["id"])
        self.assertIsNone(chat["job"])
        self.assertEqual(chat["queue"], [])
        self.assertEqual(self.call("sessions", scope="project", query="active prompt")[0]["id"], sent["id"])
        self.assertEqual(self.call("sessions", scope="project", query="queued prompt"), [])

    def test_cli_history_uses_folder_and_message_text(self):
        path = self.root / "sample.jsonl"
        lines = [{"type":"user","cwd":str(self.root),"message":{"content":"needle"}},
                 {"type":"assistant","message":{"content":[{"type":"text","text":"haystack"}]}}]
        path.write_text("\n".join(map(json.dumps, lines)))
        with patch.object(history, "all_native_files", return_value=[("claude","session",path,"title",None)]):
            result = self.call("sessions", scope="project", query="needle")[0]
            self.assertEqual((result["title"], result["last"], result["count"]), ("needle", "haystack", 2))
            self.assertEqual(self.call("sessions", scope="all", query="")[0]["id"], result["id"])
            c = self.call("resume", id=result["id"])
            self.assertEqual((c["native"],c["agent"]), ("session","claude"))
            self.assertFalse(self.call("sessions", scope="project", query="needle"))
            self.call("close")
            self.assertEqual(len(self.call("sessions", scope="project", query="needle")),1)


class Protocol(unittest.TestCase):
    def simulate(self, agent, events, allow):
        sent, updates, requests = [], [], []
        @contextmanager
        def transport(args, cwd):
            yield sent.append, lambda alive, cancel=None: iter(events)
        def approve(name, details):
            requests.append((name, details))
            return allow
        chat = store.fresh("/tmp", agent)
        bridge.append_turn(chat, {"role":"user","text":"hello"})
        with patch.object(providers, "transport", transport):
            getattr(providers,agent)(chat, lambda k,v: updates.append((k,v)), lambda:True, approve)
        self.assertEqual(len(requests),1)
        return sent,updates

    def test_claude_denial_and_stream(self):
        events = [{"type":"system","subtype":"init","session_id":"c","slash_commands":["help"]},
                  {"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Write","input":{"path":"x"}}},
                  {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}},
                  {"type":"result","result":"hello"},
                  {"type":"control_response","response":{"subtype":"success","request_id":"context","response":{
                      "totalTokens":100,"maxTokens":1000,"categories":[{"name":"Messages","tokens":100,"kind":"used"}]}}}]
        sent, updates = self.simulate("claude", events, False)
        denial = [m for m in sent if m.get("type") == "control_response"][0]
        self.assertEqual(denial["response"]["response"]["behavior"], "deny")
        self.assertIn(("context", dict(used=100, max=1000, categories=[dict(name="Messages", tokens=100, kind="used")])), updates)
        self.assertIn(("delta","hello"), updates)
        self.assertIn(("native","c"),updates)

    def test_claude_worktree_moves_the_chat(self):
        note = "Created worktree at \u201c/repo/.claude/worktrees/w\u201d on branch \u201cb\u201d."
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"EnterWorktree","input":{"name":"w"}}},
                  {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":note}]}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, updates = self.simulate("claude", events, True)
        self.assertIn(("cwd", "/repo/.claude/worktrees/w"), updates)

    def test_codex_approval_and_stream(self):
        events = [{"id":1,"result":{}},{"id":2,"result":{"thread":{"id":"c"}}},
                  {"id":22,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}},
                  {"method":"item/agentMessage/delta","params":{"delta":"hello"}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        sent, updates = self.simulate("codex",events,True)
        self.assertIn({"id":22,"result":{"decision":"accept"}}, sent)
        self.assertIn(("delta","hello"),updates)
        self.assertIn(("checkpoint","t"),updates)


if __name__ == "__main__":
    unittest.main()
