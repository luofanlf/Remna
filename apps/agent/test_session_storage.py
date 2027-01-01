"""Real SQLite, sidecar composition, model adapter and loopback HTTP. No external calls."""
import asyncio
from contextlib import closing
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from unittest.mock import patch

from ai import ToolResult
from backend import backup
from backend.errors import Failure
from backend.server import Backend
from backend.store import LOCAL_TABLES, TABLES
from learning_agent.session import Conflict, Operation, SessionInput
from test_ai import Loopback
from test_provider import Native
from test_sessions import ANSWER, LOOKUP, CONFIG, dictionary, request


class SessionStorageTest(Loopback):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.profile = self.root / "profile"
        self.profile.mkdir()
        self.project = self.root / "project"
        self.project.mkdir()
        (self.project / "file.txt").write_text("真实行号 😀\nsecond\n")
        self.native = Native(self.base)
        self.start_backend()
        self.addCleanup(lambda: self.app.store.db.close())

    def start_backend(self):
        self.app = Backend(self.profile)
        self.app.initialize({"version": 2})
        self.app.operations.settings.channel = self.native
        self.learning = self.app.learning
        self.sessions = self.learning.sessions
        self.db = self.app.store.db

    def restart(self, session):
        self.db.close()
        self.start_backend()
        return self.sessions.open(session.head.id)

    def select(self, path):
        self.app.select_workspace({"directory": str(path)})
        return self.learning.workspace

    def job(self, session, text="one", op=None, config=CONFIG):
        op = op or Operation("op-" + str(session.head.revision), session.head.revision)
        return self.learning.prompt("run", config, SessionInput(session.head.id, op, text))

    async def test_streamed_workspace_tool_survives_restart_and_reuses_original_content(self):
        workspace = self.select(self.project)
        session = self.sessions.create("study", "1", workspace)
        call = dict(index=0, id="a", type="function",
                    function=dict(name="read", arguments='{"path":"file.txt","limit":1}'))
        frames = [
            {"choices": [{"delta": {"tool_calls": [call]}, "index": 0, "finish_reason": "tool_calls"}]},
            {"choices": [], "usage": {"prompt_tokens": 16, "completion_tokens": 2, "total_tokens": 18}}
        ]
        stream = "".join("data: " + json.dumps(item) + "\n\n" for item in frames)
        self.replies = [(200, (stream + "data: [DONE]\n\n").encode())]
        self.body = {"choices": [{"message": {"content": "已读取"}, "finish_reason": "stop"}]}
        reply = await self.job(session).execute()
        original = session.page()
        self.assertEqual(len(original), 4)
        self.assertEqual(original[1].message.usage.total_tokens, 18)
        self.assertEqual(original[1].message.tool_calls[0].arguments, {"path": "file.txt", "limit": 1})
        self.assertEqual(original[2].message, ToolResult("a",
                         '{"items":[{"line":1,"text":"真实行号 😀"}],"truncated":true,"nextOffset":2}'))
        stored = "\n".join(self.db.iterdump())
        for secret in ("synthetic-test-only", str(self.project), workspace.id, "[DONE]"):
            self.assertNotIn(secret, stored)
        self.assertEqual(len(self.requests), 2)
        session = self.restart(session)
        self.assertEqual(self.sessions.list(), [session.head])
        self.assertEqual(session.page(limit=2) + session.page(after=2), original)
        self.assertFalse(session.page(limit=2)[1].incomplete)
        self.assertEqual(session.page()[-1].sources, ("read",))
        with self.assertRaises(PermissionError):
            self.job(session, "two")
        other = self.root / "other" / "project"
        other.mkdir(parents=True)
        with self.assertRaises(Conflict):
            session.resume(Operation("wrong", 4), "1", self.select(other))
        session.resume(Operation("grant", 4), "1", self.select(self.project))
        replay = self.job(session, op=Operation("op-0", 0))
        self.assertEqual(await replay.execute(), reply)
        self.assertEqual(len(self.requests), 2)
        (self.project / "file.txt").unlink()
        await self.job(session, "two").execute()
        self.assertEqual(len(self.requests), 3)
        messages = json.loads(self.requests[-1][1])["messages"]
        self.assertEqual([m["role"] for m in messages], ["system", "user", "assistant", "tool", "assistant", "user"])
        self.assertEqual(messages[3]["content"], original[2].message.content)
        self.assertEqual(messages[3]["tool_call_id"], messages[2]["tool_calls"][0]["id"])
        self.assertEqual(len(session.page()), 6)

    async def test_pause_resume_service_change_end_and_delete(self):
        session = self.sessions.create("study", "1")
        self.body = {"choices": [{"message": {"content": "hello"}}]}
        await self.job(session).execute()
        pause = Operation("pause", 2)
        prior = session.pause(pause)
        session = self.restart(session)
        self.assertEqual(session.pause(pause), prior)
        self.assertEqual(session.head.status, "paused")
        with self.assertRaises(PermissionError):
            session.resume(Operation("new", 3), "2")
        resume = Operation("resume", 3)
        session.resume(resume, "1")
        self.native.version = "2"
        with self.assertRaises(Failure):
            await self.job(session, "stale").execute()
        self.assertEqual(len(self.requests), 1)
        session.resume(Operation("allow", 5), "2", share_history=True)
        session = self.restart(session)
        session.resume(Operation("allow", 5), "2", share_history=True)
        self.assertIsNone(session.grant)
        session.resume(Operation("again", 6), "2")
        await self.job(session, "latest").execute()
        self.assertEqual(len(self.requests), 2)
        session.end(Operation("end", 9))
        session = self.restart(session)
        self.assertEqual(session.head.status, "ended")
        self.assertTrue(session.page())
        with self.assertRaises(Conflict):
            session.resume(Operation("late", 10), "2")
        session.delete(Operation("delete", 10))
        with self.assertRaises(Conflict):
            self.sessions.open(session.head.id)
        for name in LOCAL_TABLES:
            self.assertEqual(self.db.execute(f"SELECT count(*) FROM {name}").fetchone()[0], 0)

    async def test_partial_batch_after_restart_and_no_retry_of_interrupted_submit(self):
        session = self.sessions.create("study", "1")
        second = replace(LOOKUP, id="b", arguments={"term": "other"})

        def lookup(args):
            if args["term"] == "other":
                raise OSError()
            return []

        config = replace(CONFIG, tools=(dictionary(lookup),))
        with patch("ai.openai_compatible.OpenAICompatible.complete", return_value=request(LOOKUP, second)):
            with self.assertRaises(OSError):
                await self.job(session, config=config).execute()
        session = self.restart(session)
        self.assertEqual(session.page()[-1].message, ToolResult("a", "[]"))
        self.assertTrue(session.page()[1].incomplete)
        session.resume(Operation("resume", 3), "1")
        with self.assertRaises(Conflict):
            await self.job(session, op=Operation("op-0", 0), config=config).execute()
        self.body = {"choices": [{"message": {"content": "safe"}}]}
        await self.job(session, "two", config=config).execute()
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("dictionary", str(json.loads(self.requests[0][1])["messages"]))

    async def test_sql_failure_rolls_back_revision_and_receipt(self):
        session = self.sessions.create("study", "1")
        self.db.execute("""CREATE TEMP TRIGGER full BEFORE INSERT ON session_receipts
                           BEGIN SELECT RAISE(ABORT,'full'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            await self.job(session).execute()
        self.assertEqual(session.head.revision, 0)
        self.assertEqual(session.page(), [])
        self.assertIsNone(session.receipt("op-0"))
        self.assertEqual(self.requests, [])
        self.db.execute("DROP TRIGGER full")
        with patch("ai.openai_compatible.OpenAICompatible.complete", return_value=ANSWER):
            await self.job(session).execute()
        self.assertEqual(session.head.revision, 2)

    async def test_restore_failure_rolls_back_and_success_revokes_activity(self):
        session = self.sessions.create("study", "1")
        with patch("ai.openai_compatible.OpenAICompatible.complete", return_value=ANSWER):
            await self.job(session).execute()
        service = backup.Backup(self.app.store)
        service.export({})
        self.assertEqual(set(backup.read(service.file)), set(TABLES))
        self.assertNotIn("section", str(backup.read(service.file)["cards"]))
        snapshot = self.app.store.snapshot({})
        self.assertEqual(snapshot["counts"]["session_messages"], 2)
        with closing(sqlite3.connect(self.profile / "snapshot.sqlite")) as copy:
            self.assertEqual(copy.execute("SELECT count(*) FROM session_receipts").fetchone()[0], 1)
        before = session.page()
        with patch("os.fsync", side_effect=OSError()), self.assertRaises(OSError):
            service.restore({"confirm": True})
        self.assertEqual(session.page(), before)
        self.assertEqual(session.receipt("op-0").result_seq, 2)
        self.slow = True
        running = asyncio.create_task(self.job(session, "pending").execute())
        await asyncio.wait_for(self.received.wait(), 2)
        await self.app.dispatch("backup.restore", {"instanceId": self.app.instance, "confirm": True})
        self.release.set()
        with self.assertRaises(asyncio.CancelledError):
            await running
        self.assertFalse(self.sessions.list())
        self.assertIsNone(session.grant)
        with self.assertRaises(Conflict):
            session.page()
        self.assertEqual(set(backup.read(next(self.profile.glob("before-restore-*.remna")))), set(TABLES))
