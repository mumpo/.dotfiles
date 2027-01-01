"""Regression cases for native protocol events and Herdr tab/session lifetimes."""
import json
import os
import tempfile
import time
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

    def test_add_dir_takes_a_new_folder_and_refuses_the_rest(self):
        elsewhere = tempfile.TemporaryDirectory()
        self.addCleanup(elsewhere.cleanup)
        other = Path(elsewhere.name).resolve()
        (self.root / "inside").mkdir(); (self.root / "file").write_text("x")
        add = lambda path, agent="claude", slot="a": bridge.dispatch(
            self.db, "add_dir", dict(cwd=str(self.root), slot=slot, agent=agent, path=path))
        self.assertEqual(add(str(other))["dirs"], [str(other)])
        for path, message in [("", "Usage"), (str(other), "already accessible"), ("inside", "already accessible"),
                              ("missing", "was not found"), ("file", "not a directory")]:
            with self.assertRaisesRegex(ValueError, message):
                add(path)
        self.assertEqual(self.call("state")["dirs"], [str(other)])
        self.assertEqual(self.call("clear")["dirs"], [str(other)])
        self.call("open", slot="b")
        with self.assertRaisesRegex(ValueError, "only available with Claude"):
            add(str(other), agent="codex", slot="b")

    def test_stopping_one_background_task_keeps_the_turn(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            self.call("send", text="go", options={})
        chat = self.call("stop", task="b1")
        self.assertIsNotNone(chat["job"])
        self.assertEqual((chat["stopTasks"], chat["interrupt"]), (["b1"], False))

    def test_mcp_action_queues_for_a_worker_it_starts(self):
        mcp = lambda **args: bridge.dispatch(self.db, "mcp", dict(cwd=str(self.root), slot="a", agent="claude", **args))
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            chat = mcp(op="toggle", name="blender", enabled=False)
            self.assertEqual(proc.call_count, 1)
            # A live worker takes the next one.
            chat = mcp(op="list")
            self.assertEqual(proc.call_count, 1)
        # Before the first message, the agent is still the composer's choice.
        self.assertEqual(chat["agent"], "claude")
        self.assertEqual([(r["op"], r.get("name"), r.get("enabled")) for r in chat["mcpRequests"]],
                         [("toggle", "blender", False), ("list", None, None)])
        with self.assertRaises(ValueError):
            mcp(op="rm")
        # Letting the process go drops what it hadn't done, and keeps the list as the panel's cache.
        with store.transaction(self.db):
            stored = store.read(self.db, chat["id"])
            stored["mcp"] = {"servers": [{"name": "x"}], "busy": {"x": "toggle"}, "auth": {"name": "x"}}
            store.release(stored)
        self.assertEqual((stored["mcpRequests"], stored["mcp"]["busy"], stored["mcp"]["auth"]), ([], {}, None))
        self.assertEqual(stored["mcp"]["servers"], [{"name": "x"}])

    def test_mcp_replaces_an_outdated_worker_once_it_is_idle(self):
        key = self.call("state")["id"]
        with store.transaction(self.db):
            chat = store.read(self.db, key)
            chat.update(job="j", worker={"id":"old", "pid":os.getpid()})
            store.save(self.db, chat)
        mcp = lambda **args: bridge.dispatch(self.db, "mcp", dict(cwd=str(self.root), slot="a", agent="codex", **args))
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            # Mid-turn it waits, and says why.
            chat = mcp(op="list")
            self.assertEqual((chat["worker"]["id"], chat["mcp"]["notice"]), ("old", bridge.MCP_STALE))
            with store.transaction(self.db):
                chat = store.read(self.db, chat["id"])
                chat["job"] = None
                store.save(self.db, chat)
            # The view's poll replaces it once the turn is over, keeping the request.
            chat = self.call("state")
            self.assertEqual(proc.call_count, 1)
        self.assertNotEqual(chat["worker"]["id"], "old")
        self.assertEqual(chat["worker"]["version"], bridge.code_version())
        self.assertEqual([r["op"] for r in chat["mcpRequests"]], ["list"])
        self.assertNotIn("notice", chat["mcp"])

    def test_shell_starts_a_turn_its_worker_runs(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            chat = self.call("shell", command="echo now", options={})
            run = chat["messages"][-2]
            # Not run yet: the call returns at once and the worker runs it.
            self.assertEqual((run["role"], run["text"], "code" in run), ("shell", "echo now", False))
            self.assertEqual(chat["messages"][-1]["role"], "assistant")
            self.assertIsNotNone(chat["job"])
            # During a turn, a run waits in the queue like a message.
            chat = self.call("shell", command="echo later", options={})
        self.assertEqual([(m["role"], m["text"]) for m in chat["queue"]], [("shell", "echo later")])
        # Stopping keeps what the run printed and marks it stopped.
        stopped = self.call("stop")["messages"][-2]
        self.assertEqual((stopped["code"], stopped["stopped"]), (130, True))

    def test_shell_runs_in_the_interactive_shell_and_streams(self):
        zdot = self.root / "zdot"
        zdot.mkdir()
        (zdot / ".zshrc").write_text("echo rc-noise >&2\nalias greet='echo hi'\n")
        seen = []
        with patch.dict(os.environ, {"SHELL": "/bin/zsh", "ZDOTDIR": str(zdot)}):
            ran = bridge.run_shell("greet; sleep 1; echo oops >&2; exit 3", str(self.root), progress=seen.append)
        self.assertEqual(ran, dict(stdout="hi\n", stderr="oops\n", code=3))
        self.assertIn(dict(stdout="hi\n", stderr=""), seen)
        message = dict(role="shell", text="greet; sleep 1; echo oops >&2; exit 3", **ran)
        text, _ = providers.prompt(dict(native=None, messages=[message, {"role": "assistant", "text": ""}]))
        self.assertEqual(text, "<bash-input>greet; sleep 1; echo oops >&2; exit 3</bash-input>\n"
                               "<bash-stdout>hi\n</bash-stdout><bash-stderr>oops\n</bash-stderr>\n"
                               "<bash-exit-code>3</bash-exit-code>")

    def test_shell_ends_when_the_turn_stops(self):
        ticks = iter([True, True, False])
        start = time.monotonic()
        with patch.dict(os.environ, {"SHELL": "/bin/sh"}), self.assertRaises(InterruptedError):
            bridge.run_shell("sleep 30", str(self.root), alive=lambda: next(ticks))
        self.assertLess(time.monotonic() - start, 5)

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

    def test_any_file_attaches(self):
        pdf = self.root / "spec.pdf"
        pdf.write_bytes(b"%PDF-1.4 sample")
        notes = self.root / "notes.log"
        notes.write_text("log line")
        blob = self.root / "data.bin"
        blob.write_bytes(b"\0\1\2")
        with patch.object(bridge, "ROOT", self.root / "data"), patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            c = self.call("send", text="Look", images=[str(pdf), str(notes), str(blob)], options={})
        pdf.unlink()
        message = c["messages"][-2]
        self.assertEqual(message["imageNames"], ["spec.pdf", "notes.log", "data.bin"])
        text, native = providers.prompt(c, documents=True)
        self.assertEqual([Path(p).read_bytes() for p in native], [b"%PDF-1.4 sample"])
        self.assertIn("log line", text)
        self.assertIn("data.bin: " + str(blob), text)
        self.assertNotIn("notes.log: ", text)
        # Codex takes no PDF block: it gets the saved copy's path.
        text, native = providers.prompt(c)
        self.assertEqual(native, [])
        self.assertIn("spec.pdf: " + message["images"][0], text)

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

    def test_live_worker_takes_the_next_turn_and_edits_restart_it(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            first = self.call("send", text="one", options={})
            lease = first["worker"]["id"]
            # The turn ends, the process stays.
            with store.transaction(self.db):
                chat = store.read(self.db, first["id"])
                store.stop(chat)
                store.save(self.db, chat)
            second = self.call("send", text="two", options={})
            self.assertEqual((proc.call_count, second["worker"]["id"]), (1, lease))
            stopped = self.call("stop")
            self.assertTrue(stopped["interrupt"])
            edited = self.call("send", text="one again", edit=0, options={})
        self.assertEqual(proc.call_count, 2)
        self.assertNotEqual(edited["worker"]["id"], lease)
        self.assertEqual(self.call("close"), None)
        self.assertIsNone(store.read(self.db, first["id"])["worker"])

    def test_turn_after_an_update_replaces_an_outdated_worker(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            first = self.call("send", text="one", options={})
            with store.transaction(self.db):
                chat = store.read(self.db, first["id"])
                store.stop(chat)
                chat["worker"]["version"] = "old"
                store.save(self.db, chat)
            second = self.call("send", text="two", options={})
        self.assertEqual(proc.call_count, 2)
        self.assertNotEqual(second["worker"]["id"], first["worker"]["id"])
        self.assertEqual(second["worker"]["version"], bridge.code_version())

    def test_a_worker_that_died_lets_the_chat_go(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = 2 ** 22 + 7
            self.call("send", text="one", options={})
        with patch.object(bridge, "running", lambda pid: False):
            chat = self.call("state")
        self.assertEqual((chat["worker"], chat["job"]), (None, None))
        self.assertEqual(chat["error"], "The agent process ended unexpectedly.")

    def test_approve_action_keeps_answers(self):
        with patch("bridge.subprocess.Popen") as proc:
            proc.return_value.pid = os.getpid()
            chat = self.call("send", text="go", options={})
        chat["approval"] = dict(token="tok", name="AskUserQuestion", details={})
        store.save(self.db, chat)
        self.db.commit()
        done = self.call("approve", token="tok", allow=True, answers={"q":["a"]}, updatedInput={"k":1})
        self.assertEqual(done["approval"]["answers"], {"q":["a"]})
        self.assertEqual(done["approval"]["updatedInput"], {"k":1})
        self.assertIs(done["approval"]["allow"], True)


MCP0 = 1 << 20


def untitled(sent):
    """What was sent besides the title request, which every untitled Claude chat makes."""
    return [m for m in sent if m.get("request_id") != "title"]


def turn_of(text, options=None):
    """A step in a scripted session: the user sends `text` (queued when a turn is running)."""
    def send(test):
        with store.transaction(test.db):
            chat = store.read(test.db, test.key)
            message = {"role":"user", "text":text}
            chosen = chat["options"] if options is None else options
            if chat["job"]:
                message["options"] = chosen
                chat["queue"].append(message)
            else:
                bridge.start_turn(chat, message, chosen)
            store.save(test.db, chat)
    return send


def stop_pressed(test):
    with store.transaction(test.db):
        chat = store.read(test.db, test.key)
        store.stop(chat)
        chat["interrupt"] = True
        store.save(test.db, chat)


class Protocol(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        mock = patch.object(store, "ROOT", Path(tmp.name) / "data")
        mock.start()
        self.addCleanup(mock.stop)
        self.db = store.connect()
        self.addCleanup(self.db.close)

    def session(self, agent, events, allow=True, options=None, model_list=None, chat=None, text="hello"):
        """Runs one agent session over scripted events (a callable is a step: it acts on the chat, then the session
        sees a quiet tick). Returns what was sent to the agent and the updates it made, applied or not."""
        sent, updates, requests, spawns = [], [], [], []
        if chat is None:
            chat = store.fresh("/tmp", agent)
            chat["options"] = options or {}
            bridge.append_turn(chat, {"role":"user","text":text})
            chat["job"] = "j1"
        chat.update(worker={"id":"lease", "pid":os.getpid()})
        self.key = chat["id"]
        with store.transaction(self.db):
            store.save(self.db, chat)
        def incoming(alive, cancel=None, tick=False):
            for event in events:
                if callable(event):
                    event(self)
                    yield None
                else:
                    yield event
        @contextmanager
        def transport(args, cwd, env=None):
            spawns.append(args)
            yield sent.append, incoming
        port = bridge.Port(self.db, chat["id"], "lease")
        apply = port.update
        port.update = lambda kind, value: (updates.append((kind, value)), apply(kind, value))
        def approve(name, details):
            requests.append((name, details))
            return allow
        port.ask = approve
        with patch.object(providers, "transport", transport), patch.object(providers, "models", lambda: model_list or {}), \
                patch.object(bridge.subprocess, "Popen") as proc:
            proc.return_value.pid = os.getpid()
            self.outcome = getattr(providers, agent + "_session")(store.read(self.db, chat["id"]), port)
        self.requests, self.spawns = requests, spawns
        self.chat = store.read(self.db, chat["id"])
        return sent, updates

    def simulate(self, agent, events, allow, options=None, model_list=None):
        sent, updates = self.session(agent, events, allow, options, model_list)
        self.assertEqual(len(self.requests), 1)
        return sent, updates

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

    def test_claude_titles_the_session(self):
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Write","input":{}}},
                  {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"before"}}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}},
                  {"type":"control_response","response":{"subtype":"success","request_id":"title","response":{"title":"T"}}},
                  {"type":"control_response","response":{"subtype":"success","request_id":"rename"}},
                  {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"late"}}}]
        sent, updates = self.simulate("claude", events, False)
        title = [m for m in sent if m.get("request_id") == "title"][0]["request"]
        self.assertEqual((title["subtype"], title["description"]), ("generate_session_title", "User: hello"))
        rename = [m for m in sent if m.get("request_id") == "rename"][0]["request"]
        self.assertEqual((rename["subtype"], rename["title"]), ("rename_session", "T"))
        # Output after the turn ended doesn't land in its reply.
        self.assertEqual(self.chat["messages"][-1]["text"], "ok")

    def test_title_is_refreshed_every_few_turns(self):
        def due(turns):
            chat = store.fresh("/tmp", "claude")
            chat["native"] = "s"
            for n in range(turns):
                bridge.append_turn(chat, {"role":"user","text":"ask %d" % n})
            chat["job"] = "j"
            with patch.object(providers, "claude_title", lambda s: "Old"):
                sent, _ = self.session("claude", [], chat=chat)
            return [m["request"]["description"] for m in sent if m.get("request_id") == "title"]
        self.assertEqual([bool(due(n)) for n in range(1, 10)], [True, False, False, False, True, False, False, False, True])
        self.assertEqual(due(5)[0].splitlines(), ["User: ask %d" % n for n in range(5)])

    def worktree_folder(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return os.path.realpath(folder.name)

    def test_claude_worktree_moves_the_chat(self):
        where = self.worktree_folder()
        note = "Created worktree at \u201c%s\u201d on branch \u201cb\u201d." % where
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"EnterWorktree","input":{"name":"w"}}},
                  {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":note}]}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, updates = self.simulate("claude", events, True)
        self.assertIn(("cwd", where), updates)

    def test_claude_enter_worktree_by_path_moves_the_chat(self):
        where = self.worktree_folder()
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"EnterWorktree","input":{"path":where}}},
                  {"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"EnterWorktree","input":{"path":where}}]}},
                  {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"Cannot enter worktree: %s is the current working directory." % where}]}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, updates = self.simulate("claude", events, True)
        self.assertIn(("cwd", where), updates)

    def test_claude_worktree_outside_this_machine_keeps_the_folder(self):
        # A path that isn't a folder here (Claude's sandbox says `/r/w`) must not become the chat's cwd.
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"EnterWorktree","input":{"path":"/r/w"}}},
                  {"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"EnterWorktree","input":{"path":"/r/w"}}]}},
                  {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"Created worktree at “/r/w” on branch “b”."}]}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, updates = self.simulate("claude", events, True)
        self.assertFalse([u for u in updates if u[0] == "cwd"])

    def test_codex_serves_every_turn_from_one_app_server(self):
        done = lambda t: {"method":"turn/completed","params":{"turn":{"id":t}}}
        events = [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}},
                  {"method":"turn/started","params":{"turn":{"id":"t1"}}}, done("t1"),
                  turn_of("two", {"model":"m2", "permission":"full", "effort":"high"}), done("t2")]
        sent, _ = self.session("codex", events, options={"model":"m1"})
        starts = [m["params"] for m in sent if m.get("method") == "turn/start"]
        self.assertEqual(len(self.spawns), 1)
        self.assertEqual([s["input"][0]["text"] for s in starts], ["hello", "two"])
        self.assertEqual((starts[0]["model"], starts[1]["model"], starts[1]["effort"]), ("m1", "m2", "high"))
        self.assertEqual((starts[1]["sandboxPolicy"], starts[1]["approvalPolicy"]), ({"type":"dangerFullAccess"}, "never"))
        self.assertIsNone(self.chat["job"])
        # An option back to its default can't be sent per turn: a new app-server takes that turn.
        self.session("codex", events[:4] + [turn_of("three", {})], options={"model":"m1"})
        self.assertEqual(self.outcome, "respawn")

    def test_codex_approval_and_stream(self):
        events = [{"id":1,"result":{}},{"id":2,"result":{"thread":{"id":"c"}}},
                  {"id":22,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}},
                  {"method":"item/agentMessage/delta","params":{"delta":"hello"}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        sent, updates = self.simulate("codex",events,True)
        self.assertIn({"id":22,"result":{"decision":"accept"}}, sent)
        self.assertIn(("delta","hello"),updates)
        self.assertIn(("checkpoint","t"),updates)

    def mcp_chat(self, agent, *requests, job=False):
        chat = store.fresh("/tmp", agent)
        if job:
            bridge.append_turn(chat, {"role":"user","text":"hello"})
            chat["job"] = "j1"
        chat["mcpRequests"] = [dict(r, id=str(n)) for n, r in enumerate(requests)]
        return chat

    def test_claude_mcp_toggle_then_lists(self):
        status = {"mcpServers":[
            {"name":"zed","status":"disabled","scope":"user","tools":[],"config":{"type":"stdio"}},
            {"name":"Docs","status":"connected","scope":"claudeai","tools":[{}, {}],"config":{"type":"claudeai-proxy"}},
            {"name":"remote","status":"needs-auth","scope":"user","tools":[],"config":{"type":"http"}}]}
        events = [{"type":"control_response","response":{"subtype":"success","request_id":"mcp:%d" % MCP0}},
                  {"type":"control_response","response":{"subtype":"success","request_id":"mcp:%d" % (MCP0 + 1),
                                                          "response":status}}]
        sent, _ = self.session("claude", events, chat=self.mcp_chat("claude", {"op":"toggle","name":"zed","enabled":False}))
        asked = [m["request"] for m in sent if str(m.get("request_id")).startswith("mcp:")]
        self.assertEqual(asked, [{"subtype":"mcp_toggle","serverName":"zed","enabled":False}, {"subtype":"mcp_status"}])
        servers = self.chat["mcp"]["servers"]
        self.assertEqual([(s["name"], s["status"], s["tools"], s["auth"]) for s in servers],
                         [("Docs", "connected", 2, "reauth"), ("remote", "needs-auth", 0, "signin"), ("zed", "disabled", 0, None)])
        self.assertEqual(self.chat["mcp"]["busy"], {})
        # Nothing for the process to take: it never sent a message.
        self.assertFalse([m for m in sent if m.get("type") == "user"])

    def test_claude_mcp_sign_in_hands_over_the_url(self):
        events = [{"type":"control_response","response":{"subtype":"success","request_id":"mcp:%d" % MCP0,
                   "response":{"authUrl":"https://auth/x","requiresUserAction":True,"callbackExpected":True}}}]
        self.session("claude", events, chat=self.mcp_chat("claude", {"op":"auth","name":"remote"}))
        auth = self.chat["mcp"]["auth"]
        self.assertEqual((auth["name"], auth["url"]), ("remote", "https://auth/x"))
        self.assertTrue(auth["token"])

    def test_claude_mcp_failure_is_reported(self):
        events = [{"type":"control_response","response":{"subtype":"error","request_id":"mcp:%d" % MCP0,"error":"nope"}}]
        self.session("claude", events, chat=self.mcp_chat("claude", {"op":"reconnect","name":"x"}))
        self.assertEqual((self.chat["mcp"]["error"], self.chat["mcp"]["busy"]), ("nope", {}))

    def test_claude_mcp_mid_turn(self):
        events = [{"type":"result","result":"ok"}, {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, _ = self.run_claude(events, chat=self.mcp_chat("claude", {"op":"list"}, job=True))
        self.assertEqual(self.prompts(sent), ["hello"])
        self.assertIn({"subtype":"mcp_status"}, [m["request"] for m in sent if m.get("type") == "control_request"])
        self.assertEqual(self.chat["messages"][-1]["text"], "ok")

    def test_codex_mcp_lists_without_a_thread_and_toggles(self):
        origin = lambda: {"name":{"type":"user","file":"/u/config.toml","profile":None},"version":"v"}
        config = {"config":{"mcp_servers":{"blender":{"enabled":False}, "solid":{}}},
                  "origins":{"mcp_servers.blender.command":origin(), "mcp_servers.solid.command":origin()}}
        status = {"data":[{"name":"solid","authStatus":"unsupported","tools":{"a":{},"b":{}},"runtimeStatus":None,"toolsError":None},
                          {"name":"codex_apps","authStatus":"bearerToken","tools":{"c":{}},"runtimeStatus":None,"toolsError":None}],
                  "nextCursor":None}
        def toggle(test):
            with store.transaction(test.db):
                chat = store.read(test.db, test.key)
                chat["mcpRequests"] = [{"id":"t","op":"toggle","name":"blender","enabled":True}]
                store.save(test.db, chat)
        events = [{"id":1,"result":{}}, {"id":MCP0,"result":config}, {"id":MCP0 + 1,"result":status},
                  toggle, {"id":MCP0 + 2,"result":{}}, {"id":MCP0 + 3,"result":{}},
                  {"id":MCP0 + 4,"result":config}, {"id":MCP0 + 5,"result":status}]
        sent, _ = self.session("codex", events, chat=self.mcp_chat("codex", {"op":"list"}))
        methods = [m["method"] for m in sent if "id" in m]
        self.assertEqual(methods, ["initialize", "config/read", "mcpServerStatus/list", "config/value/write",
                                   "config/mcpServer/reload", "config/read", "mcpServerStatus/list"])
        write = [m["params"] for m in sent if m.get("method") == "config/value/write"][0]
        self.assertEqual(write, {"keyPath":"mcp_servers.blender.enabled", "value":True, "mergeStrategy":"replace",
                                 "filePath":"/u/config.toml"})
        servers = self.chat["mcp"]["servers"]
        self.assertEqual([(s["name"], s["status"], s["tools"], s["toggle"], s["source"]) for s in servers],
                         [("blender", "disabled", 0, True, "user"), ("codex_apps", "connected", 1, False, "built-in"),
                          ("solid", "connected", 2, True, "user")])
        self.assertIsNone(self.chat["native"])

    def test_codex_mcp_worker_switches_agent_before_the_first_message(self):
        events = [{"id":1,"result":{}}, turn_of("hi")]
        def adopt(test):
            with store.transaction(test.db):
                chat = store.read(test.db, test.key)
                chat["agent"] = "claude"
                store.save(test.db, chat)
        sent, _ = self.session("codex", [events[0], adopt, events[1]], chat=self.mcp_chat("codex"))
        self.assertEqual(self.outcome, "respawn")
        self.assertFalse([m for m in sent if m.get("method", "").startswith("thread/")])

    def claude_tool(self, name, tool_input, answer, options=None):
        events = [{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":name,"input":tool_input}},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        sent, updates = self.simulate("claude", events, answer, options)
        reply = [m for m in sent if m.get("type") == "control_response"][0]["response"]["response"]
        return reply, untitled(sent), updates

    def run_claude(self, events, **kwargs):
        sent, updates = self.session("claude", events, **kwargs)
        return untitled(sent), updates

    def prompts(self, sent):
        return [m["message"]["content"][0]["text"] for m in sent if m.get("type") == "user"]

    def test_claude_serves_every_turn_from_one_process(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        init = {"type":"system","subtype":"init","session_id":"s1"}
        events = [running, init, {"type":"result","result":"one"}, idle,
                  turn_of("second"), running, {"type":"result","result":"two"}, idle]
        sent, _ = self.run_claude(events)
        self.assertEqual(len(self.spawns), 1)
        self.assertEqual(self.prompts(sent), ["hello", "second"])
        self.assertEqual([m["text"] for m in self.chat["messages"]], ["hello", "one", "second", "two"])
        self.assertIsNone(self.chat["job"])
        self.assertEqual(len([m for m in sent if m.get("request_id") == "context"]), 2)

    def test_queued_message_is_sent_when_the_turn_ends(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        init = {"type":"system","subtype":"init","session_id":"s1"}
        events = [running, init, turn_of("next"), {"type":"result","result":"one"}, idle,
                  running, {"type":"result","result":"two"}, idle]
        sent, _ = self.run_claude(events)
        self.assertEqual(self.prompts(sent), ["hello", "next"])
        self.assertEqual([m["text"] for m in self.chat["messages"]], ["hello", "one", "next", "two"])

    def test_background_task_outlives_the_turn_and_reports_back(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        task = {"type":"system","subtype":"task_started","task_id":"b1","task_type":"local_bash","is_backgrounded":True,
                "description":"sleep 20"}
        events = [running, task, {"type":"result","result":"waiting"}, idle,
                  {"type":"system","subtype":"task_notification","task_id":"b1","status":"completed"},
                  running, {"type":"result","result":"it finished"}, idle]
        _, updates = self.run_claude(events)
        self.assertIn(("background", [dict(id="b1", type="local_bash", description="sleep 20", tool=None)]), updates)
        self.assertEqual(self.chat["background"], [])
        self.assertEqual([(m["role"], m["text"]) for m in self.chat["messages"]],
                         [("user", "hello"), ("assistant", "waiting"),
                          ("event", "Background task finished: sleep 20"), ("assistant", "it finished")])
        self.assertIsNone(self.chat["job"])

    def test_stop_interrupts_the_turn_then_ends_background_tasks(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        task = {"type":"system","subtype":"task_started","task_id":"b1","is_backgrounded":True}
        events = [running, task, stop_pressed,
                  {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"late"}}},
                  {"type":"result","is_error":True,"result":"interrupted"}, idle, stop_pressed]
        sent, _ = self.run_claude(events)
        controls = [m["request"] for m in sent if m.get("type") == "control_request" and m.get("request_id") != "context"]
        self.assertEqual(controls, [{"subtype":"interrupt"}, {"subtype":"stop_task", "task_id":"b1"}])
        # The stopped turn's late output and its error stay out of the chat.
        self.assertEqual((self.chat["messages"][-1]["text"], self.chat["error"]), ("", ""))

    def test_stop_one_background_task_leaves_the_turn_and_the_others(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        tasks = [{"type":"system","subtype":"task_started","task_id":t,"tool_use_id":"T" + t,"is_backgrounded":True}
                 for t in ("b1", "b2")]
        def stop_b2(test):
            with store.transaction(test.db):
                chat = store.read(test.db, test.key)
                chat["stopTasks"] = ["b2", "gone"]
                store.save(test.db, chat)
        sent, _ = self.run_claude([running, *tasks, stop_b2])
        controls = [m["request"] for m in sent if m.get("type") == "control_request" and m.get("request_id") != "context"]
        self.assertEqual(controls, [{"subtype":"stop_task", "task_id":"b2"}])
        self.assertEqual(self.chat["stopTasks"], [])
        self.assertEqual([b["tool"] for b in self.chat["background"]], ["Tb1", "Tb2"])
        self.assertEqual(self.chat["job"], "j1")

    def test_background_output_is_the_tail_of_its_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "b1.output")
            Path(path).write_text("".join(f"line {n}\n" for n in range(20000)))
            note = f"Command running in background with ID: b1. Output is being written to: {path}. You will be notified."
            out = bridge.background_output({"content": [{"type":"text","text":note}]})
            self.assertEqual(out["path"], path)
            self.assertEqual(out["size"], os.path.getsize(path))
            self.assertTrue(out["text"].startswith("line ") and out["text"].endswith("line 19999\n"))
            self.assertLessEqual(len(out["text"]), bridge.OUTPUT_TAIL)
        self.assertEqual(bridge.background_output({"content": "done"}), {"text":"", "size":0, "path":None})

    def test_options_change_live_and_effort_needs_a_new_process(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        events = [running, idle, turn_of("two", {"model":"opus", "permission":"edits"}), running, idle]
        sent, _ = self.run_claude(events, options={"model":"sonnet"})
        controls = [m["request"] for m in sent if m.get("type") == "control_request" and m.get("request_id") is not None
                    and m["request"]["subtype"] in ("set_model", "set_permission_mode")]
        self.assertEqual(controls, [{"subtype":"set_model", "model":"opus"}, {"subtype":"set_permission_mode", "mode":"acceptEdits"}])
        self.assertIsNone(self.outcome)
        self.run_claude([running, idle, turn_of("three", {"effort":"high"})], options={})
        self.assertEqual(self.outcome, "respawn")
        # The turn is still the chat's: the next process takes it.
        self.assertIsNotNone(self.chat["job"])
        self.assertNotEqual(self.chat.get("sent"), self.chat["job"])

    def test_added_folder_needs_a_new_process_that_is_given_it(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        def add(test):
            with store.transaction(test.db):
                chat = store.read(test.db, test.key)
                chat["dirs"] = ["/tmp/other"]
                store.save(test.db, chat)
        self.run_claude([running, idle, add, turn_of("two")])
        self.assertEqual(self.outcome, "respawn")
        self.assertIsNotNone(self.chat["job"])
        args = providers.claude_args(self.chat)[0]
        self.assertEqual(args[args.index("--add-dir") + 1], "/tmp/other")

    def test_prompt_suggestions_after_the_turn_only(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        suggest = lambda text: {"type":"prompt_suggestion","suggestion":text,"uuid":"u"}
        events = [running, suggest("too early"), idle, suggest("  run the tests  ")]
        _, updates = self.run_claude(events)
        self.assertEqual(self.chat["suggestion"], "run the tests")
        self.assertNotIn(("suggestion", "too early"), updates)
        self.assertEqual([providers.suggestion_text(t) for t in ('{"suggestion":null}', "", "x" * 1001, "{not json")],
                         [None, None, None, "{not json"])
        # A new turn clears it.
        turn_of("next")(self)
        self.assertIsNone(store.read(self.db, self.key)["suggestion"])

    def test_session_ends_after_the_idle_limit(self):
        running, idle = ({"type":"system","subtype":"session_state_changed","state":s} for s in ("running", "idle"))
        task = {"type":"system","subtype":"task_started","task_id":"b1","is_backgrounded":True}
        with patch.object(bridge, "IDLE_LIMIT", 0):
            self.run_claude([running, task, idle, None, None])
            # A background task keeps the process up: the scripted events all ran.
            self.assertEqual(self.chat["background"], [{"id":"b1", "type":"", "description":"", "tool":None}])
            sent, _ = self.run_claude([running, idle, turn_of("never sent")])
        self.assertEqual(self.prompts(sent), ["hello"])

    def test_claude_starts_with_the_chat_options_and_suggestions(self):
        self.run_claude([], options={"permission":"plan", "model":"m"})
        args = self.spawns[0]
        self.assertEqual(args[args.index("--permission-mode") + 1], "plan")
        self.assertEqual(args[args.index("--model") + 1], "m")
        self.assertIn("--prompt-suggestions", args)

    def test_plan_maps_to_each_agent(self):
        self.assertEqual(providers.CLAUDE_MODES["plan"], "plan")
        self.assertEqual(providers.CODEX_MODES["plan"], ("read-only", "on-request"))

    def test_exit_plan_mode_approval_returns_to_the_previous_mode(self):
        plan = {"plan":"1. do it"}
        reply, sent, updates = self.claude_tool("ExitPlanMode", plan, True, {"permission":"plan", "prePlan":"edits"})
        self.assertEqual(reply, {"behavior":"allow", "updatedInput":plan})
        switch = [m for m in sent if m.get("type") == "control_request"][0]["request"]
        self.assertEqual(switch, {"subtype":"set_permission_mode", "mode":"acceptEdits"})
        self.assertIn(("permission", "edits"), updates)
        self.assertIn(("plan", "1. do it"), updates)

    def test_exit_plan_mode_defaults_back_to_ask(self):
        reply, sent, updates = self.claude_tool("ExitPlanMode", {"plan":"p"}, True, {"permission":"plan"})
        self.assertEqual([m for m in sent if m.get("type") == "control_request"][0]["request"]["mode"], "default")
        self.assertIn(("permission", "ask"), updates)

    def test_exit_plan_mode_keep_planning_sends_feedback_and_stays(self):
        reply, sent, updates = self.claude_tool("ExitPlanMode", {"plan":"p"}, dict(allow=False, message="add tests"))
        self.assertEqual(reply, {"behavior":"deny", "message":"add tests"})
        self.assertFalse([m for m in sent if m.get("request", {}).get("subtype") == "set_permission_mode"])
        self.assertFalse([u for u in updates if u[0] in ("permission", "plan")])
        reply, *_ = self.claude_tool("ExitPlanMode", {"plan":"p"}, False)
        self.assertEqual(reply["behavior"], "deny")
        self.assertIn("keep planning", reply["message"])

    def test_ask_user_question_answers_extend_the_original_input(self):
        original = {"questions":[{"question":"Which db?", "header":"DB", "multiSelect":False, "options":[{"label":"pg","description":""}]},
                                 {"question":"Which extras?", "header":"X", "multiSelect":True, "options":[]}]}
        answer = dict(allow=True, answers={"Which db?":["pg"], "Which extras?":["a", "b", "custom"]})
        reply, *_ = self.claude_tool("AskUserQuestion", original, answer)
        self.assertEqual(reply, {"behavior":"allow", "updatedInput":dict(original, answers={"Which db?":"pg", "Which extras?":"a, b, custom"})})
        reply, *_ = self.claude_tool("AskUserQuestion", original, False)
        self.assertEqual(reply["behavior"], "deny")

    def codex_turn(self, events, answer, options, model_list=None):
        sent, updates = self.simulate("codex", [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}}, *events], answer,
                                      options, model_list)
        return sent, updates

    def turn_start(self, sent):
        return [m for m in sent if m.get("method") == "turn/start"][0]["params"]

    def test_codex_native_plan_mode_and_approval(self):
        events = [{"method":"item/completed","params":{"item":{"id":"p","type":"plan","text":"the plan"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        opts = {"permission":"plan", "prePlan":"edits", "model":"m1"}
        sent, updates = self.codex_turn(events, True, opts)
        mode = self.turn_start(sent)["collaborationMode"]
        self.assertEqual((mode["mode"], mode["settings"]["model"]), ("plan", "m1"))
        self.assertEqual(self.requests[0], ("ExitPlanMode", {"plan":"the plan"}))
        queued = [v for k, v in updates if k == "enqueue"]
        self.assertEqual((queued[0]["text"], queued[0]["options"]["permission"]), ("Go ahead with the plan.", "edits"))
        self.assertIn(("plan", "the plan"), updates)

    def test_codex_keep_planning_queues_feedback_in_plan_mode(self):
        events = [{"method":"item/completed","params":{"item":{"id":"p","type":"plan","text":"the plan"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        opts = {"permission":"plan", "model":"m1"}
        _, updates = self.codex_turn(events, dict(allow=False, message="smaller"), opts)
        queued = [v for k, v in updates if k == "enqueue"]
        self.assertEqual((queued[0]["text"], queued[0]["options"]["permission"]), ("smaller", "plan"))
        self.assertIn(("dismissedPlan", "the plan"), updates)
        _, updates = self.codex_turn(events, False, opts)
        self.assertFalse([u for u in updates if u[0] in ("enqueue", "plan")])
        self.assertIn(("dismissedPlan", "the plan"), updates)

    def codex_modes(self, sent):
        return [m["params"].get("collaborationMode") for m in sent if m.get("method") == "turn/start"]

    def plan_turn(self, answer=True):
        return [{"method":"turn/started","params":{"turn":{"id":"t1"}}},
                {"method":"item/completed","params":{"item":{"id":"p","type":"plan","text":"the plan"}}},
                {"method":"turn/completed","params":{"turn":{"id":"t1"}}}]

    def test_codex_leaving_plan_after_approval_resets_the_mode_to_default(self):
        edits = {"model":"m1", "permission":"edits"}
        # Approving queues "Go ahead with the plan." in the previous mode; that turn is the one leaving plan.
        events = self.plan_turn() + [{"method":"turn/started","params":{"turn":{"id":"t2"}}}, turn_of("more", edits),
                                     {"method":"turn/completed","params":{"turn":{"id":"t2"}}}]
        sent, _ = self.codex_turn(events, True, {"permission":"plan", "prePlan":"edits", "model":"m1"})
        plan, default, again = self.codex_modes(sent)
        self.assertEqual(plan["mode"], "plan")
        self.assertEqual((default["mode"], default["settings"]["model"]), ("default", "m1"))
        # Once Codex has started a default turn, the next one doesn't repeat it.
        self.assertIsNone(again)

    def test_codex_default_reset_is_retried_until_a_turn_starts(self):
        edits = {"model":"m1", "permission":"edits"}
        events = self.plan_turn() + [turn_of("go", edits), {"id":11, "error":{"message":"busy"}},
                                     turn_of("retry", edits), {"id":12, "result":{}},
                                     {"method":"turn/started","params":{"turn":{"id":"t2"}}},
                                     {"method":"turn/completed","params":{"turn":{"id":"t2"}}}]
        sent, updates = self.codex_turn(events, False, {"permission":"plan", "model":"m1"})
        modes = [m and m["mode"] for m in self.codex_modes(sent)]
        self.assertEqual(modes, ["plan", "default", "default"])

    def test_codex_resumed_thread_starts_in_default_not_whatever_it_was_left_in(self):
        chat = store.fresh("/tmp", "codex")
        chat["native"] = "old"
        chat["options"] = {"model":"m1", "permission":"edits"}
        bridge.append_turn(chat, {"role":"user", "text":"hello"})
        chat["job"] = "j1"
        events = [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"old"}}},
                  {"method":"turn/started","params":{"turn":{"id":"t1"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t1"}}}]
        sent, _ = self.session("codex", events, chat=chat)
        self.assertEqual([m["method"] for m in sent if m.get("method", "").startswith("thread/")], ["thread/resume"])
        self.assertEqual(self.codex_modes(sent)[0]["mode"], "default")

    def test_codex_fresh_thread_without_plan_sends_no_collaboration_mode(self):
        sent, _ = self.session("codex", [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}},
                                         {"method":"turn/completed","params":{"turn":{"id":"t"}}}], True, {"model":"m1"})
        self.assertEqual(self.codex_modes(sent), [None])

    def test_codex_plan_item_outside_plan_mode_is_shown_not_dropped(self):
        events = [{"method":"item/completed","params":{"item":{"id":"p","type":"plan","text":"stray plan"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        sent, updates = self.session("codex", [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}}, *events],
                                     True, {"permission":"edits", "model":"m1"})
        self.assertIn(("final_text", "stray plan"), updates)
        self.assertEqual(self.requests, [])

    def test_codex_compact_runs_its_own_request_instead_of_a_turn(self):
        events = [{"method":"turn/started","params":{"turn":{"id":"t"}}},
                  {"method":"item/started","params":{"item":{"id":"c","type":"contextCompaction"}}},
                  {"method":"item/completed","params":{"item":{"id":"c","type":"contextCompaction"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        for text in ("/compact", "/compact keep the API notes"):
            sent, updates = self.session("codex", [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}}, *events],
                                         True, {"model":"m1"}, text=text)
            self.assertEqual([m["method"] for m in sent if m.get("method") in ("turn/start", "thread/compact/start")],
                             ["thread/compact/start"])
            self.assertEqual([m["params"] for m in sent if m.get("method") == "thread/compact/start"], [{"threadId":"c"}])
            self.assertIn(("status", "Compacting…"), updates)
            self.assertIn(("tool", ("c", {"type":"contextCompaction"})), updates)
            self.assertIsNone(self.chat["job"])

    def test_claude_compact_goes_to_the_cli_as_its_own_slash_command(self):
        sent, _ = self.run_claude([{"type":"result","result":"ok"}], text="/compact keep the API notes")
        self.assertEqual(self.prompts(sent), ["/compact keep the API notes"])

    def test_claude_compaction_shows_as_an_action(self):
        events = [{"type":"system","subtype":"compact_boundary","uuid":"u1"}, {"type":"result","result":""}]
        _, updates = self.run_claude(events, text="/compact")
        self.assertIn(("tool", ("u1", {"type":"contextCompaction"})), updates)

    def test_codex_text_merely_starting_like_compact_is_a_normal_turn(self):
        sent, _ = self.session("codex", [{"id":1,"result":{}}, {"id":2,"result":{"thread":{"id":"c"}}},
                                         {"method":"turn/completed","params":{"turn":{"id":"t"}}}], True, {}, text="/compaction")
        self.assertEqual([m["method"] for m in sent if m.get("method") in ("turn/start", "thread/compact/start")], ["turn/start"])

    def test_codex_plan_falls_back_to_read_only_with_a_note(self):
        events = [{"method":"item/completed","params":{"item":{"type":"agentMessage","text":"my proposal"}}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        sent, updates = self.codex_turn(events, True, {"permission":"plan"})
        start = self.turn_start(sent)
        self.assertNotIn("collaborationMode", start)
        self.assertIn(providers.PLAN_NOTE, start["input"][0]["text"])
        thread = [m for m in sent if m.get("method") == "thread/start"][0]["params"]
        self.assertEqual((thread["sandbox"], thread["approvalPolicy"]), ("read-only", "on-request"))
        self.assertEqual(self.requests[0], ("ExitPlanMode", {"plan":"my proposal"}))

    def test_codex_user_input_request_gets_answers_by_question_id(self):
        question = {"id":"q1", "header":"H", "question":"Which?", "options":[{"label":"a","description":"d"}]}
        events = [{"id":30,"method":"item/tool/requestUserInput","params":{"questions":[question]}},
                  {"method":"turn/completed","params":{"turn":{"id":"t"}}}]
        sent, _ = self.codex_turn(events, dict(allow=True, answers={"Which?":["a"]}), {})
        self.assertIn({"id":30, "result":{"answers":{"q1":{"answers":["a"]}}}}, sent)
        self.assertEqual(self.requests[0][0], "AskUserQuestion")
        self.assertEqual(self.requests[0][1]["questions"][0]["multiSelect"], False)

    def test_subagent_events_stay_out_of_the_reply(self):
        call = {"type":"tool_use","id":"A","name":"Agent","input":{"description":"Wait"}}
        events = [{"type":"assistant","message":{"content":[call]}},
                  {"type":"system","subtype":"task_started","task_id":"t1","tool_use_id":"A","description":"Wait",
                   "subagent_type":"general-purpose","is_backgrounded":False,"prompt":"sleep"},
                  {"type":"assistant","parent_tool_use_id":"A","message":{"model":"claude-haiku-5-5","content":[
                      {"type":"text","text":"sub text"}]}},
                  {"type":"system","subtype":"task_progress","task_id":"t1","tool_use_id":"A","usage":{"total_tokens":5}},
                  {"type":"system","subtype":"task_notification","task_id":"t1","tool_use_id":"A","status":"completed",
                   "usage":{"total_tokens":9,"duration_ms":1200},"handback_report":{"text":"done"}},
                  {"type":"system","subtype":"task_started","task_id":"b1","owned_by_subagent":True},
                  {"type":"result","result":"ok"},
                  {"type":"control_response","response":{"subtype":"error","request_id":"context"}}]
        _, updates = self.run_claude(events)
        self.assertNotIn(("final_text", "sub text"), updates)
        self.assertIn(("subagent", ("A", "assistant", "claude-haiku-5-5", [{"type":"text","text":"sub text"}])), updates)
        agents = [v for k, v in updates if k == "agent"]
        self.assertEqual([a[0] for a in agents], ["A", "A", "A"])
        self.assertEqual((agents[0][1]["prompt"], agents[0][1]["background"], agents[0][1]["status"]), ("sleep", False, "running"))
        self.assertEqual((agents[2][1]["status"], agents[2][1]["tokens"], agents[2][1]["elapsed"], agents[2][1]["report"]),
                         ("completed", 9, 1200, "done"))

    def test_subagent_transcript_places_tools_and_hides_the_handback(self):
        agent = {}
        bridge.record_subagent(agent, "user", None, [{"type":"text","text":"prompt"}])
        bridge.record_subagent(agent, "assistant", "m", [{"type":"text","text":"Looking."}])
        bridge.record_subagent(agent, "assistant", "m", [{"type":"tool_use","id":"b","name":"Bash","input":{"command":"ls"}}])
        bridge.record_subagent(agent, "user", None, [{"type":"tool_result","tool_use_id":"b","content":[{"type":"text","text":"x" * 5000}]}])
        bridge.record_subagent(agent, "assistant", "m", [{"type":"tool_use","id":"h","name":"SubagentHandback","input":{"message":"All done"}}])
        bridge.record_subagent(agent, "user", None, [{"type":"tool_result","tool_use_id":"h","content":"delivered"}])
        log = agent["log"]
        self.assertEqual(agent["model"], "m")
        self.assertEqual(log["text"], "Looking.\n\nAll done")
        self.assertEqual(list(log["tools"]), ["b"])
        self.assertEqual(log["tools"]["b"]["pos"], len("Looking."))
        self.assertEqual(log["tools"]["b"]["name"], "Bash")
        self.assertLess(len(log["tools"]["b"]["content"]), 4100)

    def test_verdict_carries_answers(self):
        self.assertEqual(providers.verdict(True)["allow"], True)
        v = providers.verdict(dict(allow=True, answers={"q":["a"]}, updatedInput={"x":1}))
        self.assertEqual((v["answers"], v["updatedInput"], v["session"], v["message"]), ({"q":["a"]}, {"x":1}, False, ""))


if __name__ == "__main__":
    unittest.main()
