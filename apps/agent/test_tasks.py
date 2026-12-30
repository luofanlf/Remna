import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ai.openai_compatible import OpenAICompatible
from learning_agent import skills
from backend.backup import capture
from backend.errors import Failure
from backend.inputs import new_id
from backend.server import Backend
from test_core import SAMPLES, answer, batch, tool
from test_provider import Native


class TaskTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.events = []
        self.app = Backend(Path(folder.name), notify=self.events.append)
        self.app.initialize({"version": 2})
        self.db = self.app.store.db
        self.addCleanup(self.db.close)
        self.tasks = self.app.tasks
        self.addAsyncCleanup(self.tasks.close)
        self.native = Native("http://127.0.0.1:1/v1")
        self.tasks.settings.channel = self.native
        self.deck = (await self.call("deck.create", name="目标"))["id"]
        self.card = await self.call("card.create", deckId=self.deck, front="RDB 保存什么？", back="快照")
        doc = await self.call("document.import", title="文档", text="a" * 3800 + "\n\nRDB 保存快照。")
        self.key = doc["id"]
        self.grade = dict(kind="answer.grade", card=self.card, response=" 保存\n快照 ")
        self.generate = dict(kind="cards.generate", documentId=self.key, preferred=self.deck,
                             instruction="只问 RDB")

    async def call(self, method, **params):
        return await self.app.dispatch(method, {"instanceId": self.app.instance, **params})

    async def start(self, task):
        task_id = new_id()
        reply = await self.call("task.start", taskId=task_id, **task)
        self.assertEqual(reply, dict(instanceId=self.app.instance, taskId=task_id, accepted=True))
        return task_id

    async def wait(self, task_id):
        for _ in range(200):
            state = await self.call("task.status", taskId=task_id)
            if state["type"] not in ("started", "progress"):
                await asyncio.sleep(0)
                events = [item for item in self.events if item["taskId"] == task_id]
                self.assertEqual([event["seq"] for event in events], list(range(1, state["seq"] + 1)))
                self.assertEqual(events[0]["type"], "started")
                self.assertEqual(events[-1]["type"], state["type"])
                self.assertTrue(all(e["type"] == "progress" for e in events[1:-1]))
                return state
            await asyncio.sleep(0.002)
        self.fail("missing terminal state")

    async def test_untrusted_input_rejected_before_start(self):
        for args in ({**self.grade, "path": "/file"}, {**self.grade, "response": "答" * 20001},
                     {**self.generate, "section": {}}, {**self.generate, "instruction": "文" * 501}):
            with self.assertRaises(Failure):
                await self.start(args)
        self.assertEqual(self.events, [])

    async def test_grade_and_stale_feedback(self):
        before = capture(self.db)
        with patch.object(OpenAICompatible, "complete", return_value=answer(SAMPLES["grade"]["replies"][1])) as chat:
            done = await self.wait(await self.start(self.grade))
            self.assertIsNone(done["feedback"]["suggestedRating"])
            messages = chat.await_args.args[0].messages
            self.assertEqual(json.loads(messages[1].content),
                             {"front": "RDB 保存什么？", "back": "快照", "response": "保存\n快照"})
            self.assertEqual(chat.await_count, 1)
        self.assertNotIn("feedback", str(self.events))
        self.assertNotIn("快照", str(self.events))
        self.assertEqual(capture(self.db), before)

        async def edit(request):
            await self.call("card.edit", **self.card, deckId=self.deck, front="changed", back="other")
            return answer(SAMPLES["grade"]["replies"][0])

        with patch.object(OpenAICompatible, "complete", side_effect=edit):
            result = await self.wait(await self.start(self.grade))
        self.assertEqual(result["code"], "state")
        self.assertNotIn("feedback", result)

    async def test_resume_from_zero_card_segment_and_no_automatic_accept(self):
        replies = [batch(tool("list_decks"), tool("read_document", "doc")),
                   answer({"cards": []}), answer(SAMPLES["generate"]["invalid"])]
        with patch.object(OpenAICompatible, "complete", side_effect=replies) as chat:
            failed = await self.wait(await self.start(self.generate))
            self.assertEqual(failed["type"], "failed")
            history = [call.args[0].messages for call in chat.await_args_list]
            self.assertEqual(list(map(len, history)), [2, 5, 2])
            self.assertEqual(json.loads(history[0][1].content)["preferred"], "目标")
            self.assertEqual(self.events[1]["completed"], 1)
        self.assertEqual(self.tasks.drafts.completed(self.key), 1)
        with patch.object(OpenAICompatible, "complete", return_value=answer(SAMPLES["generate"]["replies"][0])) as chat:
            done = await self.wait(await self.start(self.generate))
            self.assertEqual(done["type"], "completed")
            self.assertEqual(chat.await_count, 1)
            self.assertEqual(self.events[-2]["completed"], 2)
            await self.wait(await self.start(self.generate))
            self.assertEqual(chat.await_count, 1)
        result = await self.call("draft.list", documentId=self.key)
        self.assertEqual((result["completed"], result["total"]), (2, 1))
        self.assertEqual(result["cards"][0]["category"], "目标")
        self.assertEqual((await self.call("library.list"))["total"], 1)
        self.assertNotIn("synthetic-test-only", str(capture(self.db)) + str(self.events))

    async def test_invalid_authority_and_identity(self):
        for task in ({**self.grade, "tools": []}, {**self.grade, "back": "untrusted"},
                     {**self.generate, "preferred": "missing"}, {**self.generate, "instruction": "📚" * 251},
                     {"kind": "review.confirm"}, {"kind": "draft.accept"}):
            with self.assertRaises(Failure):
                await self.start(task)
        self.assertEqual(self.events, [])
        with patch.object(OpenAICompatible, "complete", return_value=answer({"cards": []})):
            key = await self.start(self.generate)
            with self.assertRaises(Failure):
                await self.call("task.start", taskId=key, **self.grade)
            await self.wait(key)
            with self.assertRaises(Failure):
                await self.call("task.start", taskId=key, **self.generate)

    async def test_replacement_cancellation_and_parallel_grading(self):
        entered = asyncio.Event()
        async def stall(request):
            self.assertFalse(self.db.in_transaction)
            if not request.tools:
                return answer(SAMPLES["grade"]["replies"][0])
            entered.set()
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                return answer({"cards": []})  # A late result may never commit.
        with patch.object(OpenAICompatible, "complete", side_effect=stall):
            first = await self.start(self.generate)
            await asyncio.wait_for(entered.wait(), 1)
            parallel = await self.start(self.grade)
            self.assertEqual((await self.wait(parallel))["type"], "completed")
            second = await self.start(self.generate)
            self.assertEqual((await self.wait(first))["type"], "cancelled")
            await self.call("task.cancel", taskId=second)
            self.assertEqual((await self.wait(second))["type"], "cancelled")
            await self.tasks.close()
        self.assertEqual(self.tasks.drafts.completed(self.key), 0)

    async def test_restore_and_configuration_revoke_grants(self):
        await self.call("backup.export")
        async def restore(request):
            await self.call("backup.restore", confirm=True)
            return answer({"cards": []})
        with patch.object(OpenAICompatible, "complete", side_effect=restore):
            result = await self.wait(await self.start(self.generate))
            self.assertEqual(result["type"], "cancelled")
        async def changed(request):
            self.native.version = "other"
            return answer({"cards": []})
        with patch.object(OpenAICompatible, "complete", side_effect=changed):
            result = await self.wait(await self.start(self.generate))
            self.assertEqual(result["type"], "failed")
        self.assertEqual(self.tasks.drafts.completed(self.key), 0)

    async def test_skill_timeout_no_retry(self):
        async def slow(request):
            await asyncio.sleep(10)
        skill = skills.Skill(skills.GRADE_ANSWER.prompt, 1, .025)
        with patch.object(skills, "GRADE_ANSWER", skill), patch.object(OpenAICompatible, "complete", side_effect=slow) as chat:
            result = await self.wait(await self.start(self.grade))
            self.assertEqual(result["code"], "model")
            self.assertEqual(chat.await_count, 1)
