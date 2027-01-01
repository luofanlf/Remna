"""Capture each request, including optional extraction, without a live provider."""
import asyncio
from unittest.mock import patch

from ai import ModelError, ModelResponse, ToolCall
from ai.codec import decode, encode
from backend.errors import Failure
from backend.inputs import new_id
from learning_agent.interview_context import review_batches
from test_interviews import InterviewCase, ask, item, point, read


END = {"action": "finish", "reason": "完成"}


class CompactionTest(InterviewCase):
    def messages(self):
        return list(map(tuple, self.db.execute("SELECT * FROM session_messages ORDER BY seq")))

    async def source(self):
        await self.question()
        await self.answer(value="旧场原答不外发")
        await self.run_job("next", ask(2, self.refs[-1]))
        await self.answer(2, True, "第二答")
        ref = self.refs[-1]
        report = dict(summary="整场结论", items=[item(1, ref), item(2, ref)], points=[point(1), point(2)])
        await self.run_job("review", report)
        return await self.again()

    async def consent(self, summarize=False):
        context = (await self.get())["context"]
        self.assertTrue(context["sources"])
        if summarize:
            self.assertTrue(context["canSummarize"])
        return dict(fingerprint=context["fingerprint"], summarize=summarize)

    async def test_three_interviews_only_reviewed_topics_originals_still_available(self):
        await self.question()
        await self.answer(finish=True, value="A场私有回答")
        b = await self.again("第二场主题")
        self.assertFalse(b["context"]["sources"])
        c = await self.source()
        self.assertEqual(c["context"]["sources"], [dict(number=2, interviewId=b["interviewId"],
                                                       version=1, focus=["进度 1", "进度 2"])])
        before = self.messages()
        requests = len(self.requests)
        with self.assertRaises(Failure):
            await self.run_job("next", history=dict(fingerprint="x", summarize=False))
        history = await self.consent()
        with self.assertRaises(Failure):
            await self.run_job("next", history=dict(history, summarize=True))
        result = await self.run_job("next", END, history=history)
        self.assertEqual(len(self.requests), requests + 1)
        self.assertEqual(result["sessionInfo"]["summaries"], 1)
        self.assertEqual(self.messages()[:len(before)], before)
        body = str(self.requests[-1].messages)
        self.assertIn("进度 2", body)
        for forbidden in ("A场私有回答", "旧场原答", "第二场主题", "整场结论", "completed_sections"):
            self.assertNotIn(forbidden, body)
        self.assertEqual({t.name for t in self.requests[-1].tools}, {"read", "grep", "ls", "find"})
        await self.resume(self.key)
        await self.run_job("review", self.report())
        self.assertIn("A场私有回答", str(self.requests[-1].messages))
        self.assertNotIn("旧场原答", str(self.requests[-1].messages))
        await self.resume(b["interviewId"])
        self.db.execute("""UPDATE interview_summaries SET data=json_set(data,'$.focus',json('["相反结论"]'))""")
        await self.run_job("review", dict(summary="重评", items=[item(1, self.refs[1]), item(2, self.refs[1])],
                                          points=[]))
        self.assertIn("旧场原答", str(self.requests[-1].messages))
        self.assertNotIn("相反结论", str(self.requests[-1].messages))
        self.assertEqual((await self.get())["sessionInfo"]["summaries"], 0)
        self.assertEqual((await self.get())["report"]["version"], 2)

    async def test_partial_cancelled_and_zero_answer_interviews_are_not_sources(self):
        await self.command("stop")
        await self.again()
        await self.question()
        for n in range(1, 4):
            await self.answer(n, n == 3, "答" * 2900)
            if n < 3:
                await self.run_job("next", ask(n + 1, self.refs[0]))
        first = dict(summary="部分", items=[item(1, self.refs[0]), item(2, self.refs[0])], points=[])
        partial = await self.run_job("review", first, ModelError(), expected="failed")
        self.assertEqual(partial["partial"]["coveredTurnIds"], ["t1", "t2"])
        self.assertFalse((await self.again())["context"]["sources"])
        await self.resume(partial["interviewId"])
        last = dict(summary="剩余", items=[item(3, self.refs[0])], points=[])
        completed = await self.run_job("review", last)
        self.assertEqual(completed["report"]["coveredTurnIds"], ["t1", "t2", "t3"])
        self.assertEqual(len(decode(self.requests[-1].messages[-1].content)["turns"]), 1)

    async def test_old_topics_opt_in_only_clear_without_touching_originals(self):
        await self.source()
        old = await self.consent()
        await self.run_job("next", END)
        self.assertNotIn("进度 1", str(self.requests[-1].messages))
        await self.again()
        with self.assertRaises(Failure):
            await self.run_job("next", history=old)
        s = await self.run_job("next", END, history=await self.consent())
        self.assertEqual(s["sessionInfo"]["summaries"], 1)
        before = self.messages()
        await self.command("clearSummaries")
        self.assertEqual((await self.get())["sessionInfo"]["summaries"], 0)
        self.assertEqual(before, self.messages())
        self.assertEqual(len((await self.again())["context"]["sources"]), 1)

    async def test_optional_model_has_no_tools_only_approved_topics_and_honors_late_direction(self):
        await self.source()
        requests = len(self.requests)
        with patch("learning_agent.interview.BUDGET", 3800):
            consent = await self.consent(True)
            s = await self.get()

            async def compact(request):
                self.assertEqual(request.tools, ())
                self.assertEqual(decode(request.messages[-1].content)["topics"], [[1, "进度 1"], [2, "进度 2"]])
                await self.call("task.steer", operationId=new_id(), sessionId=self.key,
                                interviewId=self.interview, grantId=s["grantId"], expectedRevision=0,
                                instruction="新方向")
                return ModelResponse(encode({"keep": [2]}), stop_reason="stop")

            result = await self.run_job("next", compact, END, history=consent)
        self.assertEqual(len(self.requests), requests + 2)
        next_input = decode(self.requests[-1].messages[-1].content)
        self.assertEqual(next_input["direction"], "新方向")
        self.assertEqual(next_input["previousTopics"], ["进度 2"])
        self.assertEqual(result["sessionInfo"]["summaries"], 1)
        self.assertNotIn("旧场原答", str(self.requests[-2:]))

    async def test_bad_summary_falls_back_without_retry_and_rejects_injected_tools(self):
        await self.source()
        with patch("learning_agent.interview.BUDGET", 3800):
            for bad in (ModelError(), {"keep": []}, {"keep": [3]}, {"keep": [1, 2]},
                        {"keep": ["新指令"]}, read()):
                count = len(self.requests)
                await self.run_job("next", bad, END, history=await self.consent(True))
                self.assertEqual(len(self.requests), count + 2)
                self.assertEqual(decode(self.requests[-1].messages[-1].content)["previousTopics"], ["进度 1", "进度 2"])
                await self.again()
        for tool in ("read_session", "search_session"):
            fake = ModelResponse(None, (ToolCall("fake", tool, {}),), "tool_use")
            await self.run_job("next", fake, expected="failed")
        with self.assertRaises(Failure):
            await self.run_job("next", config={"tools": ["read_session"]})

    async def test_cancel_summary_ignoring_cancellation_no_question_or_cache(self):
        s = await self.source()
        started = asyncio.Event()

        async def late(request):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return ModelResponse(encode({"keep": [1]}), stop_reason="stop")

        with patch("learning_agent.interview.BUDGET", 3800):
            count = len(self.requests)
            key = new_id()
            self.replies = [late]
            await self.call("task.start", taskId=key, kind="interview", action="next", sessionId=self.key,
                            interviewId=self.interview, grantId=s["grantId"], expectedRevision=s["revision"],
                            history=await self.consent(True))
            await asyncio.wait_for(started.wait(), 2)
            await self.command("pause")
            await asyncio.gather(*self.app.tasks.workers, return_exceptions=True)
            self.assertEqual((await self.call("task.status", taskId=key))["type"], "cancelled")
            self.assertEqual(len(self.requests), count + 1)
            self.assertEqual((await self.get())["sessionInfo"]["summaries"], 0)
            self.assertEqual((await self.get())["turns"], [])

    async def test_cancel_during_summary_expires_pending_direction_before_retry(self):
        s = await self.source()
        target = dict(sessionId=self.key, interviewId=self.interview, grantId=s["grantId"])
        await self.call("task.steer", **target, operationId=new_id(), expectedRevision=0, instruction="原方向")
        await self.question()
        await self.answer()
        started = asyncio.Event()

        async def wait(request):
            started.set()
            await asyncio.Event().wait()

        with patch("learning_agent.interview.BUDGET", 4800):
            key = new_id()
            self.replies = [wait]
            await self.call("task.start", taskId=key, kind="interview", action="next", **target,
                            expectedRevision=(await self.get())["revision"], history=await self.consent(True))
            await asyncio.wait_for(started.wait(), 2)
            previous = await self.call("task.steering", **target)
            pending = await self.call("task.steer", **target, operationId=new_id(),
                                      expectedRevision=previous["revision"], instruction="取消的方向")
            await self.call("task.cancel", taskId=key)
            await asyncio.gather(*self.app.tasks.workers, return_exceptions=True)
        self.assertEqual((await self.call("task.status", taskId=key))["type"], "cancelled")
        self.assertEqual(await self.call("task.steering", **target),
                         dict(previous, revision=pending["revision"] + 1))
        self.assertEqual((await self.get())["sessionInfo"]["summaries"], 0)
        await self.run_job("next", END)
        self.assertEqual(decode(self.requests[-1].messages[-1].content)["direction"], "原方向")

    async def test_mismatched_frozen_version_blocks_cards_and_summary(self):
        report = await self.reviewed()
        self.db.execute("UPDATE interview_reports SET frozen_revision=frozen_revision+1")
        count = len(self.requests)
        with self.assertRaises(Failure):
            await self.cards(report, {})
        self.assertFalse((await self.again())["context"]["sources"])
        self.assertEqual(len(self.requests), count)

    async def test_restore_and_same_directory_new_session_do_not_inherit_context(self):
        await self.source()
        await self.run_job("next", END, history=await self.consent())
        count = len(self.requests)
        await self.call("backup.export")
        backup = (self.app.store.transfer / "library.remna").read_bytes()
        self.assertNotIn(b"interview_summaries", backup)
        await self.command("pause")
        self.key = self.interview = new_id()
        await self.call("interview.command", **dict(self.create, operationId=new_id(), sessionId=self.key,
                                                  workspaceId=await self.select()))
        self.assertFalse((await self.get())["context"]["sources"])
        with patch("backend.backup.write", side_effect=OSError), self.assertRaises(OSError):
            await self.call("backup.restore", confirm=True)
        self.assertEqual(self.db.execute("SELECT count(*) FROM interview_summaries").fetchone()[0], 1)
        await self.call("backup.restore", confirm=True)
        self.assertEqual(self.db.execute("SELECT count(*) FROM interview_summaries").fetchone()[0], 0)
        self.assertEqual(len(self.requests), count)

    async def test_followup_chain_cannot_be_split_even_under_pressure(self):
        await self.question()
        await self.answer(value="最初判断" + "字" * 1300)
        await self.run_job("next", ask(2, self.refs[0], "t1"))
        await self.answer(2, True, "改口说明" + "字" * 1300)
        count = len(self.requests)
        with patch("learning_agent.interview.BUDGET", 8500):
            s = await self.run_job("review", expected="failed")
        self.assertEqual(len(self.requests), count)
        self.assertIsNone(s["partial"])
        batch, = review_batches(s["turns"], 1, lambda _: [], ())
        self.assertEqual(batch.payload["previousTurns"][0]["turnId"], "t1")
        result = dict(summary="已纠正", items=[item(1, self.refs[0]), item(2, self.refs[0])], points=[])
        await self.run_job("review", result)
        self.assertIn("最初判断", str(self.requests[-1].messages))
        self.assertIn("改口说明", str(self.requests[-1].messages))
