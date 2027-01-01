"""End-to-end business operations against a temporary project, SQLite and a scripted model."""
import asyncio
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ai import ModelError, ModelResponse, ToolCall, ToolResult
from agent_core.agent import check_pairs
from ai.codec import decode, encode
from backend.backup import capture
from backend.errors import Failure
from backend.inputs import new_id
from backend.server import Backend
from test_provider import Native


def read(path="a.py"):
    return ModelResponse(None, (ToolCall("read-1", "read", {"path": path}),), "tool_use")


def ask(number, ref, parent=None):
    return dict(action="ask", question=f"问题 {number}？", focus=f"进度 {number}",
                parentTurnId=parent, evidenceIds=[ref])


def item(number, ref, verdict="partial"):
    return dict(turnId=f"t{number}", verdict=verdict, reason=f"评价 {number}",
                referenceAnswer=f"参考 {number}", evidenceIds=[ref] if ref else [])


def point(*numbers):
    return dict(title=f"考点 {numbers[0]}", turnIds=[f"t{n}" for n in numbers], reason="巩固")


def draft(name="进度", back="依据段落记录", key="p1", turn="t1"):
    return dict(front=name, back=back, reason="重练", pointIds=[key], turnIds=[turn])


def selection(d, allow=False):
    return dict(id=d["id"], revision=d["revision"], deckId=d["deckId"], front=d["front"],
                back=d["back"], duplicateKey=d["duplicateKey"], allowDuplicate=allow)


class InterviewCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "data"
        self.root.mkdir()
        self.project = self.root.parent / "example"
        self.project.mkdir()
        (self.project / "a.py").write_text("completed_sections = 1")
        (self.project / "b.py").write_text("secret_unselected = 2")
        self.key = new_id()
        self.interview = self.key
        self.requests = []
        self.replies = []
        self.refs = []
        self.native = Native("http://127.0.0.1:1/v1")
        self.start()
        self.addAsyncCleanup(self.close)
        self.deck = (await self.call("deck.create", name="项目"))["id"]
        self.ws = await self.select()
        project = await self.call("interview.saveProject", name="example", workspaceId=self.ws, sourceDeckId=None)
        self.binding = dict(projectId=project["id"], projectRevision=project["revision"])
        self.create = dict(action="create", **self.binding, sessionId=self.key, operationId=new_id(), expectedRevision=0,
                           workspaceId=self.ws, base=self.native.base, model="text", topic="可靠性", deckId=self.deck)
        await self.call("interview.command", **self.create)

    def start(self):
        self.app = Backend(self.root)
        self.app.initialize({"version": 2})
        self.db = self.app.store.db
        self.app.operations.settings.channel = self.native
        self.app.learning.services.model = lambda *_a, **_k: self.model

    async def close(self):
        await self.app.tasks.close()
        self.db.close()

    async def model(self, request):
        self.requests.append(request)
        value = self.replies.pop(0)
        if callable(value):
            value = value(request)
        if asyncio.iscoroutine(value):
            return await value
        if isinstance(value, Exception):
            raise value
        return value if isinstance(value, ModelResponse) else ModelResponse(encode(value), stop_reason="stop")

    async def call(self, method, **params):
        return await self.app.dispatch(method, dict(instanceId=self.app.instance, **params))

    async def select(self, path=None):
        return (await self.call("workspace.select", directory=str(path or self.project)))["id"]

    async def get(self, **params):
        return await self.call("interview.get", sessionId=self.key, interviewId=self.interview, **params)

    async def command(self, action, **data):
        return await self.call("interview.command", action=action, sessionId=self.key, interviewId=self.interview, operationId=new_id(),
                               expectedRevision=(await self.get())["revision"], **data)

    async def run_job(self, action, *outputs, expected="completed", **params):
        s = await self.get()
        key = new_id()
        self.replies = list(outputs)
        await self.call("task.start", taskId=key, kind="interview", action=action, sessionId=self.key, interviewId=self.interview,
                        grantId=s["grantId"], expectedRevision=s["revision"], **params)
        await asyncio.gather(*self.app.tasks.workers, return_exceptions=True)
        status = await self.call("task.status", taskId=key)
        self.assertEqual(status["type"], expected, status)
        self.assertFalse(set(status) & {"summary", "content", "answer", "items", "drafts"})
        return await self.get()

    async def question(self, n=1, path="a.py"):
        def respond(request):
            ref = decode(request.messages[-1].content)["evidenceId"]
            self.refs.append(ref)
            return ask(n, ref)
        return await self.run_job("next", read(path), respond)

    async def answer(self, n=1, finish=False, value="原始回答"):
        await self.command("answer", turnId=f"t{n}", text=value, finish=finish)

    def report(self):
        return dict(summary="总评不要旁带", items=[item(1, self.refs[0], "incorrect")], points=[point(1)])

    async def reviewed(self):
        await self.question()
        await self.answer(finish=True)
        return await self.run_job("review", self.report())

    async def cards(self, s, data, expected="completed", ids=None):
        return await self.run_job("cards", data, reportId=s["report"]["reportId"],
                                  reportVersion=s["report"]["version"], pointIds=ids or ["p1"], expected=expected)

    async def again(self, topic="另一场"):
        s = await self.get()
        cmd = dict(action="again", sessionId=self.key, interviewId=self.interview, newInterviewId=new_id(),
                   grantId=s["grantId"], expectedRevision=s["revision"], topic=topic, deckId=self.deck,
                   operationId=new_id())
        receipt = await self.call("interview.command", **cmd)
        self.assertEqual({"revision": receipt["revision"]}, await self.call("interview.command", **cmd))
        self.interview = cmd["newInterviewId"]
        self.assertEqual(receipt["grantId"], (await self.get())["grantId"])
        return await self.get()

    async def resume(self, interview):
        self.interview = interview
        await self.command("resume", sourceDeckId=None, workspaceId=await self.select(), base=self.native.base, model="text")


class InterviewTest(InterviewCase):
    async def test_two_first_questions_receipts_and_old_review_after_restart(self):
        with self.assertRaises(Failure):
            await self.again()
        await self.question()
        await self.answer(finish=True, value="只给首场的答复")
        old = await self.get()
        new = await self.again()
        self.assertEqual((new["number"], new["turns"], new["remaining"]), (2, [], 10))
        self.assertNotEqual(old["grantId"], new["grantId"])
        self.assertEqual(len(await self.call("interview.list")), 2)
        with self.assertRaises(Failure):
            await self.call("task.steering", sessionId=self.key, interviewId=self.key, grantId=new["grantId"])
        with self.assertRaises(Failure):
            await self.call("interview.get", sessionId=new_id(), interviewId=self.interview)
        with self.assertRaises(Failure):
            await self.call("interview.evidence", sessionId=self.key, interviewId=self.interview,
                            evidenceId=self.refs[0])
        await self.question(path="b.py")
        self.assertNotIn("只给首场", str(self.requests[-1]))
        await self.answer(finish=True, value="第二场的答复")
        second = await self.run_job("review", dict(summary="第二场", items=[item(1, self.refs[1])], points=[point(1)]))
        await self.close()
        self.start()
        await self.resume(self.key)
        first = await self.run_job("review", self.report())
        self.assertIn("只给首场", str(self.requests[-1]))
        self.assertNotIn("第二场", str(self.requests[-1]))
        self.assertEqual(first["report"]["version"], second["report"]["version"])
        with self.assertRaises(Failure):
            await self.get(reportId=second["report"]["reportId"])
        batch = (await self.cards(first, dict(drafts=[draft(), draft("待审")])))["batch"]
        await self.command("accept", batchId=batch["id"], items=[selection(batch["drafts"][0])])
        third = await self.again("第三场")
        self.assertEqual(third["sessionInfo"]["pending"], 1)
        card = capture(self.db)["cards"][0]
        link = await self.call("interview.citation", id=card["id"], revision=1)
        self.assertEqual((link["interviewId"], link["topic"], link["turns"][0]["answer"]),
                         (self.key, "可靠性", "只给首场的答复"))
        with self.assertRaises(Failure):
            await self.get(batchId=batch["id"])
        await self.command("end")
        self.assertTrue(all(i["phase"] == "ended" for i in await self.call("interview.list")))
        self.assertEqual((await self.get())["sessionInfo"]["pending"], 0)
        await self.command("delete")
        self.assertFalse(await self.call("interview.list"))
        self.assertEqual(len(capture(self.db)["cards"]), 1)

    async def test_reopen_no_replay_scope_and_receipts(self):
        self.assertEqual(await self.call("interview.command", **self.create), {"revision": 1})
        self.assertFalse(self.requests)
        with self.assertRaises(Failure):
            await self.call("interview.command", **dict(self.create, topic="替换"))
        s = await self.question()
        with self.assertRaises(Failure):
            await self.answer(value="  ")
        original = dict(sessionId=self.key, interviewId=self.interview, operationId=new_id(), expectedRevision=s["revision"],
                        action="answer", turnId="t1", text=" 保留空格 ", finish=False)
        receipt = await self.call("interview.command", **original)
        s = await self.run_job("next", ModelError(), expected="failed")
        self.assertEqual(s["turns"][0]["answer"], " 保留空格 ")
        self.assertEqual(await self.call("interview.command", **original), receipt)
        self.assertEqual(s["remaining"], 9)
        await self.close()
        self.start()
        old = await self.get()
        self.assertTrue(old["paused"])
        self.assertEqual(old["turns"], s["turns"])
        self.assertEqual(len(self.requests), 3)
        other = self.project.parent / "other" / "example"
        other.mkdir(parents=True)
        for path, base in [(other, self.native.base), (self.project, "wrong")]:
            with self.assertRaises(Failure):
                await self.command("resume", sourceDeckId=None, workspaceId=await self.select(path), base=base, model="text")
        grant = dict(action="resume", sourceDeckId=None, sessionId=self.key, interviewId=self.interview, operationId=new_id(), expectedRevision=old["revision"],
                     workspaceId=await self.select(), base=self.native.base, model="text")
        await self.call("interview.command", **grant)
        await self.command("pause")
        await self.call("interview.command", **grant)
        self.assertIsNone((await self.get())["grantId"])
        self.assertNotIn(self.ws, "\n".join(self.db.iterdump()))
        self.assertEqual(len(self.requests), 3)

    async def test_direction_freeze_skip_and_parent_budget(self):
        s = await self.question()
        target = dict(sessionId=self.key, interviewId=self.interview, grantId=s["grantId"])
        async def steer(value):
            current = await self.call("task.steering", **target)
            return await self.call("task.steer", **target, expectedRevision=current["revision"],
                                   instruction=value, operationId=new_id())
        await steer("旧")
        await steer(None)
        await steer("新")
        await self.answer()

        async def late(request):
            self.assertEqual(decode(request.messages[-1].content)["direction"], "新")
            self.assertEqual((await steer("晚到"))["nextSection"], 3)
            return ModelResponse(encode(ask(2, self.refs[0], "t1")), stop_reason="stop")

        s = await self.run_job("next", late)
        self.assertEqual(s["turns"][1]["direction"], "新")
        await self.answer(2)
        s = await self.run_job("next", ask(3, self.refs[0], "t2"))
        self.assertEqual(s["turns"][2]["direction"], "晚到")
        await self.answer(3)
        await self.run_job("next", ask(4, self.refs[0], "t3"), expected="failed")
        await self.run_job("next", ask(4, self.refs[0]))
        await self.command("skip", turnId="t4")
        await self.run_job("next", ask(5, self.refs[0], "t4"), expected="failed")
        for n in range(5, 11):
            s = await self.run_job("next", ask(n, self.refs[0]))
            self.assertEqual(len(s["turns"]), n)
            await self.answer(n)
        self.assertEqual((await self.get())["phase"], "review")
        self.assertEqual((await self.get())["remaining"], 0)
        with self.assertRaises(Failure):
            await self.run_job("next")
        count = self.db.execute("SELECT count(*) FROM session_messages WHERE role='user'").fetchone()[0]
        self.assertEqual(count, 10)

    async def test_stop_before_first_answer_and_cancel_in_flight(self):
        await self.run_job("next", ask(1, "fake"), expected="failed")
        s = await self.get()
        started = asyncio.Event()

        async def wait(request):
            started.set()
            await asyncio.Event().wait()

        self.replies = [wait]
        key = new_id()
        args = dict(kind="interview", sessionId=self.key, interviewId=self.interview, grantId=s["grantId"],
                    action="next", expectedRevision=s["revision"])
        await self.call("task.start", taskId=key, **args)
        await asyncio.wait_for(started.wait(), 2)
        self.assertTrue((await self.call("task.start", taskId=key, **args))["accepted"])
        with self.assertRaises(Failure):
            await self.call("task.start", taskId=key, **dict(args, action="review"))
        with self.assertRaises(Failure):
            await self.call("task.start", taskId=new_id(), **args)
        await self.call("workspace.release", id=self.ws)
        self.assertEqual((await self.call("task.status", taskId=key))["type"], "cancelled")
        self.assertEqual((await self.get())["turns"], [])
        await asyncio.gather(*self.app.tasks.workers, return_exceptions=True)
        await self.command("resume", sourceDeckId=None, workspaceId=await self.select(), base=self.native.base, model="text")
        s = await self.run_job("next", dict(action="finish", reason="没有依据"))
        self.assertEqual(s["phase"], "review")
        with self.assertRaises(Failure):
            await self.run_job("review")
        self.assertFalse(capture(self.db)["cards"])

    async def test_repeat_task_start_replays_latest_event_without_another_request(self):
        events = []
        self.app.tasks.notify = events.append
        s = await self.get()
        key = new_id()
        args = dict(kind="interview", action="next", sessionId=self.key, interviewId=self.interview, taskId=key,
                    grantId=s["grantId"], expectedRevision=s["revision"])
        self.replies = [dict(action="finish", reason="没有依据")]
        ack = await self.call("task.start", **args)
        await asyncio.gather(*self.app.tasks.workers)
        status = await self.call("task.status", taskId=key)
        self.assertEqual(status["type"], "completed")
        self.assertEqual(events[-1], status)
        events.clear()
        self.assertEqual(await self.call("task.start", **args), ack)
        self.assertEqual(events, [])
        await asyncio.sleep(0)
        self.assertEqual(events, [status])
        self.assertEqual(len(self.requests), 1)

    async def test_request_budget_pairs_and_incomplete_results(self):
        await self.question()
        await self.answer(value="早先的答案" + "字" * 2600)
        await self.question(2, "b.py")
        await self.answer(2, value="刚才的答案")
        before = (await self.get())["revision"]
        with patch("learning_agent.interview.BUDGET", 6000):
            s = await self.run_job("next", ask(3, self.refs[1]))
        self.assertTrue(s["truncated"])
        self.assertEqual(s["contextStart"], 2)
        req = self.requests[-1]
        check_pairs(req.messages)
        self.assertIn("刚才的答案", str(req.messages))
        self.assertNotIn("早先的答案", str(req.messages))
        self.assertEqual(sum(isinstance(m, ToolResult) for m in req.messages), 1)
        self.assertEqual(s["revision"], before + 2)
        await self.answer(3)
        count = len(self.requests)
        with patch("learning_agent.interview.BUDGET", 100):
            await self.run_job("next", expected="failed")
        self.assertEqual(len(self.requests), count)
        bad = ModelResponse(encode(ask(4, self.refs[1])), stop_reason="unknown")
        s = await self.run_job("next", bad, expected="failed")
        self.assertEqual(s["remaining"], 7)
        self.assertTrue(s["turns"][0]["answer"].startswith("早先的答案"))

    async def test_mixed_tool_group_never_leaks_unselected_evidence(self):
        pair = ModelResponse(None, (ToolCall("a", "read", {"path": "a.py"}),
                                    ToolCall("b", "read", {"path": "b.py"})), "tool_use")
        def ask_first(req):
            self.refs.extend(decode(m.content)["evidenceId"] for m in req.messages if isinstance(m, ToolResult))
            return ask(1, self.refs[0])
        await self.run_job("next", pair, ask_first)
        await self.answer(finish=True)
        s = await self.run_job("review", self.report())
        await self.cards(s, dict(drafts=[draft()]))
        self.assertNotIn("secret_unselected", str(self.requests[-1].messages))
        check_pairs(self.requests[-1].messages)
        with self.assertRaises(Failure):
            await self.call("interview.evidence", sessionId=self.key, interviewId=self.interview, evidenceId=self.refs[1])

    async def test_cards_do_not_replay_unscoped_assistant_text_alongside_a_read(self):
        await self.question()
        await self.answer(value="第一题私有标记")
        call = ModelResponse("上一题原话 第一题私有标记", read("b.py").tool_calls, "tool_use")

        def respond(request):
            self.refs.append(decode(request.messages[-1].content)["evidenceId"])
            return ask(2, self.refs[1])

        await self.run_job("next", call, respond)
        await self.answer(2, True, "选中的原答")
        report = dict(summary="整场", items=[item(1, self.refs[0]), item(2, self.refs[1])],
                      points=[point(1), point(2)])
        s = await self.run_job("review", report)
        await self.cards(s, dict(drafts=[draft(key="p2", turn="t2")]), ids=["p2"])
        messages = self.requests[-1].messages
        check_pairs(messages)
        self.assertNotIn("第一题私有标记", str(messages))
        self.assertFalse(any(isinstance(m, ToolResult) for m in messages))
        self.assertIn("选中的原答", str(messages))
        evidence = await self.call("interview.evidence", sessionId=self.key, interviewId=self.interview, evidenceId=self.refs[1])
        self.assertEqual(evidence["arguments"], {"path": "b.py"})

    async def test_review_point_scope_and_report_versions(self):
        await self.question()
        await self.answer()
        await self.question(2, "b.py")
        await self.answer(2, True, "其他问题用户回答")
        a, b = self.refs
        for items in ([item(1, a)], [item(1, a), item(1, b)], [item(1, "fake"), item(2, b)]):
            s = await self.run_job("review", dict(self.report(), items=items), expected="failed")
            self.assertIsNone(s["report"])
        value = dict(self.report(), items=[item(1, a, "incorrect"), item(2, b, "correct")],
                     points=[point(1), point(2)])
        report = await self.run_job("review", value)
        with self.assertRaises(Failure):
            await self.cards(report, {}, ids=["p9"])
        for drafts in ([draft(back="原始回答")], [draft(back="\ufeff 原始回答 \ufeff")],
                       [draft(" \ufeff \ufeff")], [draft(back="\ufeff")], [draft(turn="t2")], [draft()] * 11):
            s = await self.cards(report, dict(drafts=drafts), "failed")
            self.assertFalse(s["batches"])
        s = await self.cards(report, dict(drafts=[draft()]))
        req = self.requests[-1]
        self.assertEqual(req.tools, ())
        body = str(req.messages)
        for absent in ["其他问题用户回答", "总评不要旁带", "secret_unselected", "评价 2"]:
            self.assertNotIn(absent, body)
        for present in ["原始回答", "completed_sections", "评价 1", "参考 1"]:
            self.assertIn(present, body)
        evidence = await self.call("interview.evidence", sessionId=self.key, interviewId=self.interview, evidenceId=a)
        self.assertEqual(evidence["arguments"], {"path": "a.py"})
        s = await self.run_job("review", dict(value, items=[item(1, None, "unverified"), item(2, b)]))
        self.assertEqual(s["report"]["version"], 2)
        self.assertEqual(len(s["report"]["points"]), 1)
        self.assertEqual(s["batchReport"], report["report"])
        with self.assertRaises(Failure):
            await self.cards(report, {})
        empty = await self.cards(s, dict(drafts=[], emptyReason="依据不足"))
        self.assertEqual(empty["batch"]["drafts"], [])
        self.assertEqual(len(empty["batches"]), 2)

    async def split_review(self):
        await self.question()
        for n in range(1, 4):
            await self.answer(n, n == 3, f"答案{n}" + "文" * 2900)
            if n != 3:
                await self.run_job("next", ask(n + 1, self.refs[0]))
        first = dict(summary="前半", items=[item(1, self.refs[0]), item(2, self.refs[0])], points=[point(1, 2)])
        last = dict(summary="后半", items=[item(3, self.refs[0])], points=[point(3)])
        return first, last

    async def test_late_second_batch_after_cancellation_cannot_publish(self):
        first, last = await self.split_review()
        started = asyncio.Event()

        async def late(request):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return ModelResponse(encode(last), stop_reason="stop")

        self.replies = [first, late]
        s = await self.get()
        key = new_id()
        await self.call("task.start", taskId=key, kind="interview", action="review", sessionId=self.key, interviewId=self.interview,
                        grantId=s["grantId"], expectedRevision=s["revision"])
        await asyncio.wait_for(started.wait(), 2)
        before = await self.get()
        self.assertEqual(before["partial"]["coveredTurnIds"], ["t1", "t2"])
        await self.call("task.cancel", taskId=key)
        await asyncio.gather(*self.app.tasks.workers, return_exceptions=True)
        self.assertEqual((await self.call("task.status", taskId=key))["type"], "cancelled")
        self.assertEqual(await self.get(), before)
        resumed = await self.run_job("review", last)
        self.assertEqual(resumed["report"]["coveredTurnIds"], ["t1", "t2", "t3"])

    async def test_partial_review_retries_only_missing_and_preserves_prior_report(self):
        first, last = await self.split_review()
        s = await self.run_job("review", first, ModelError(), expected="failed")
        self.assertEqual(s["partial"]["coveredTurnIds"], ["t1", "t2"])
        self.assertIsNone(s["report"])
        s = await self.run_job("review", last)
        self.assertNotIn("答案1", str(self.requests[-1].messages))
        self.assertEqual(s["report"]["coveredTurnIds"], ["t1", "t2", "t3"])
        self.assertIsNone(s["partial"])
        retry = await self.run_job("review", first, ModelError(), expected="failed")
        self.assertEqual(retry["partial"]["version"], 2)
        self.assertEqual(retry["report"], s["report"])
        self.assertNotIn("前半", str(self.requests[-1].messages))
        s = await self.run_job("review", last)
        self.assertEqual(s["report"]["version"], 2)
        self.assertEqual(len(s["report"]["points"]), 2)

    async def test_duplicate_deck_changes_backup_and_restore(self):
        s = await self.reviewed()
        s = await self.cards(s, dict(drafts=[draft("AB  c")]))
        key = s["batch"]["id"]
        d = s["batch"]["drafts"][0]
        await self.call("deck.delete", id=self.deck)
        with self.assertRaises(Failure):
            await self.command("accept", batchId=key, items=[selection(d)])
        deck = (await self.call("deck.create", name="新分类"))["id"]
        await self.command("edit", id=d["id"], revision=1, front=d["front"], back=d["back"], deckId=deck)
        d = (await self.get())["batch"]["drafts"][0]
        await self.call("card.create", deckId=deck, front="ab C", back="已有")
        with self.assertRaises(Failure):
            await self.command("accept", batchId=key, items=[selection(d, True)])
        d = (await self.get())["batch"]["drafts"][0]
        self.assertEqual(d["duplicates"], ["新分类"])
        with self.assertRaises(Failure):
            await self.command("accept", batchId=key, items=[selection(d)])
        await self.command("accept", batchId=key, items=[selection(d, True)])
        await self.call("backup.export")
        backup = (self.app.store.transfer / "library.remna").read_bytes()
        self.assertNotIn(self.key.encode(), backup)
        with patch("backend.backup.write", side_effect=OSError), self.assertRaises(OSError):
            await self.call("backup.restore", confirm=True)
        self.assertEqual((await self.get())["batch"]["drafts"][0]["status"], "accepted")
        self.assertEqual((await self.call("interview.projects"))[0]["sessionCount"], 1)
        self.assertEqual(await self.call("backup.restore", confirm=True), 2)
        self.assertFalse(await self.call("interview.list"))
        self.assertFalse(await self.call("interview.projects"))
        self.assertIsNone(self.app.learning.workspace)
        self.assertFalse(self.db.execute("PRAGMA foreign_key_check").fetchall())

    async def test_partial_accept_edit_duplicate_rollback_and_provenance(self):
        s = await self.reviewed()
        s = await self.cards(s, dict(drafts=[draft("新  卡"), draft("新 卡"), draft("留着"), draft("拒绝")]))
        a, b, c, d = s["batch"]["drafts"]
        self.assertEqual(a["duplicates"], ["项目"])
        await self.command("reject", id=d["id"], revision=1)
        await self.command("edit", id=b["id"], revision=1, front="修改", back="修改后的答案", deckId=self.deck)
        with self.assertRaises(Failure):
            await self.command("accept", batchId=s["batch"]["id"], items=[selection(a, True)])
        a, b, c, d = (await self.get())["batch"]["drafts"]
        self.assertEqual(a["duplicates"], [])
        cmd = dict(action="accept", sessionId=self.key, interviewId=self.interview, operationId=new_id(),
                   expectedRevision=(await self.get())["revision"],
                   batchId=s["batch"]["id"], items=[selection(a), selection(b)])
        from backend.library import insert_card
        def fail(*args):
            insert_card(*args)
            raise sqlite3.IntegrityError()
        with patch("backend.interview_store.insert_card", side_effect=fail), self.assertRaises(sqlite3.IntegrityError):
            await self.call("interview.command", **cmd)
        self.assertFalse(capture(self.db)["cards"])
        receipt = await self.call("interview.command", **cmd)
        self.assertEqual(await self.call("interview.command", **cmd), receipt)
        self.assertEqual([d["status"] for d in (await self.get())["batch"]["drafts"]],
                         ["accepted", "accepted", "pending", "rejected"])
        data = capture(self.db)
        self.assertEqual(len(data), 8)
        self.assertEqual(len(data["cards"]), 2)
        for name in ("memory_states", "review_logs", "practice_logs", "documents", "drafts"):
            self.assertFalse(data[name])
        card = dict(id=data["cards"][0]["id"], revision=1)
        citation = await self.call("interview.citation", **card)
        self.assertEqual(citation["turns"][0]["answer"], "原始回答")
        revised = await self.call("card.edit", **card, deckId=self.deck, front="换题", back="修改")
        self.assertTrue((await self.call("interview.citation", **revised))["stale"])
        await self.call("card.delete", **revised)
        self.assertEqual(await self.call("interview.command", **cmd), receipt)
        self.assertEqual(len(capture(self.db)["cards"]), 1)
        await self.command("end")
        await self.command("delete")
        self.assertEqual(await self.call("interview.list"), [])
        self.assertEqual(len(capture(self.db)["cards"]), 1)
        self.assertFalse(self.db.execute("SELECT * FROM interview_drafts").fetchall())
