import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ai import TextDelta
from ai.openai_compatible import OpenAICompatible
from learning_agent import actions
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
        self.app.operations.settings.channel = self.native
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

    async def test_preview_opt_in_cancellation_and_snapshot_isolation(self):
        for request in (dict(self.generate, preview=True), dict(self.grade, preview=1)):
            with self.assertRaises(Failure):
                await self.start(request)
        waiting = asyncio.Event()

        async def grade(request):
            request.on_delta(TextDelta('{"verdict":"correct","feedback":"预览'))
            request.on_delta(TextDelta('等待'))
            waiting.set()
            await asyncio.Event().wait()

        before = capture(self.db)
        with patch.object(OpenAICompatible, "complete", side_effect=grade):
            key = await self.start(dict(self.grade, preview=True))
            await asyncio.wait_for(waiting.wait(), 2)
            state = await self.call("task.status", taskId=key)
            self.assertEqual(state["type"], "started")
            self.assertNotIn("预览", str(state))
            await self.call("task.cancel", taskId=key)
            await asyncio.sleep(0.08)
        self.assertEqual([x["type"] for x in self.events], ["started", "preview", "cancelled"])
        self.assertEqual(self.events[1]["preview"], dict(feedback="预览", covered=[], missing=[], errors=[]))
        self.assertNotIn("seq", self.events[1])
        self.assertEqual(self.events[2]["seq"], 2)
        self.assertEqual(capture(self.db), before)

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
        self.assertEqual((await self.call("draft.list", documentId=self.key))["completed"], 1)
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

    async def test_workspace_does_not_grant_files_to_grading_or_document_generation(self):
        with TemporaryDirectory() as project:
            selected = await self.call("workspace.select", directory=project)
            self.assertEqual(len(self.app.learning.workspace_tools(selected["id"])), 4)
            with patch.object(OpenAICompatible, "complete",
                              return_value=answer(SAMPLES["grade"]["replies"][1])) as model:
                self.assertEqual((await self.wait(await self.start(self.grade)))["type"], "completed")
                self.assertEqual(model.await_args.args[0].tools, ())
            with patch.object(OpenAICompatible, "complete",
                              return_value=batch(tool("read", path="notes.txt"))) as model:
                self.assertEqual((await self.wait(await self.start(self.generate)))["type"], "failed")
                self.assertEqual(model.await_count, 1)
                self.assertEqual({item.name for item in model.await_args.args[0].tools}, {
                    "list_decks", "read_document", "search_cards", "get_document_progress", "save_drafts"
                })
            await self.call("workspace.release", id=selected["id"])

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
        self.assertEqual((await self.call("draft.list", documentId=self.key))["completed"], 0)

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
        self.assertEqual((await self.call("draft.list", documentId=self.key))["completed"], 0)

    async def test_skill_timeout_no_retry(self):
        async def slow(request):
            await asyncio.sleep(10)
        from dataclasses import replace
        config = replace(actions.GRADE_ANSWER, seconds=.025)
        with patch.object(actions, "GRADE_ANSWER", config), patch.object(OpenAICompatible, "complete", side_effect=slow) as chat:
            result = await self.wait(await self.start(self.grade))
            self.assertEqual(result["code"], "model")
            self.assertEqual(chat.await_count, 1)

    async def test_autonomous_three_sections_receipts_and_restart(self):
        notes = "x" * 3800 + "\n\nRDB 保存快照。" + "y" * 3790 + "\n\nAOF 记录写命令。"
        doc = await self.call("document.import", title="Redis", text=notes)
        params = {**self.generate, "documentId": doc["id"]}
        card = dict(front="何时使用 RDB？", back="保留快照", category="Redis", quote="RDB 保存快照")
        replies = [
            batch(tool("read_document")), batch(tool("save_drafts", "empty", cards=[])),
            batch(tool("search_cards", keyword="rdb"), tool("get_document_progress", "p")),
            batch(tool("read_document", "full")), batch(tool("save_drafts", "s", cards=[card])),
            answer({"cards": [dict(card, quote="错误引用")]}),
        ]
        with patch.object(OpenAICompatible, "complete", side_effect=replies) as model:
            key = await self.start(params)
            agent = self.tasks.active[params["kind"]].job.agent
            trace = []
            agent.subscribe(trace.append)
            failed = await self.wait(key)
            self.assertEqual(failed["type"], "failed")
            self.assertEqual([e["completed"] for e in self.events if e["type"] == "progress"], [1, 2])
            self.assertEqual(len({s.call_id for s in trace if s.phase == "agent_end"}), 3)
            self.assertTrue(all(s.run_id == key for s in trace))
            self.assertEqual(agent.run.attempts, 6)
            requests = [item.args[0] for item in model.await_args_list]
            self.assertEqual([len(r.messages) for r in requests], [2, 4, 2, 5, 7, 2])
            self.assertNotIn("x" * 3800, requests[0].messages[1].content)
            self.assertNotIn("AOF", str(requests[2]))
            self.assertEqual(json.loads(requests[3].messages[-2].content), ["RDB 保存什么？"])
            self.assertEqual(json.loads(requests[3].messages[-1].content),
                             {"completed": 1, "current": 2, "total": 3})
            self.assertNotIn("y" * 3790, str(requests[5]))
        await self.tasks.close()
        self.db.close()
        self.app = Backend(self.app.root, notify=self.events.append)
        self.app.initialize({"version": 2})
        self.addCleanup(self.app.store.db.close)
        self.addAsyncCleanup(self.app.tasks.close)
        self.app.operations.settings.channel = self.native
        pending = await self.call("draft.list", documentId=doc["id"])
        self.assertEqual((pending["completed"], pending["total"]), (2, 1))
        self.assertEqual(pending["cards"][0]["category"], "目标")
        final = dict(card, front="AOF 记录什么？", quote="记录写命令", back="写命令")
        with patch.object(OpenAICompatible, "complete", return_value=answer({"cards": [final]})) as model:
            done = await self.wait(await self.start(params))
            self.assertEqual(done["type"], "completed")
            self.assertIn("AOF", model.await_args.args[0].messages[1].content)
            await self.wait(await self.start(params))
            self.assertEqual(model.await_count, 1)
        pending = await self.call("draft.list", documentId=doc["id"])
        self.assertEqual((pending["completed"], pending["total"]), (3, 2))
        self.assertEqual((await self.call("library.list"))["total"], 1)
        self.assertEqual(self.app.store.db.execute("SELECT count(*) FROM review_logs").fetchone()[0], 0)

    async def test_no_progress_for_unauthorized_or_unread_section(self):
        save = tool("save_drafts", "s", cards=[])
        for reply in (answer({"cards": []}), answer({"completed": True}), batch(save),
                      batch(save, tool("read_document")), batch(tool("read_document", section=1)),
                      batch(tool("get_document_progress", documentId="other")),
                      batch(tool("save_drafts", cards=[], index=0))):
            with patch.object(OpenAICompatible, "complete", return_value=reply) as model:
                result = await self.wait(await self.start(self.generate))
                self.assertEqual(result["type"], "failed")
                self.assertEqual(model.await_count, 1)
        self.assertFalse(any(e["type"] == "progress" for e in self.events))
        self.assertEqual((await self.call("draft.list", documentId=self.key))["completed"], 0)

    async def test_cancel_on_tool_return_or_before_commit(self):
        for boundary in ("tool_execution_end", "agent_end"):
            with patch.object(OpenAICompatible, "complete", side_effect=[
                    batch(tool("read_document")), answer({"cards": []})]) as model:
                key = await self.start(self.generate)
                agent = self.tasks.active["cards.generate"].job.agent
                agent.subscribe(lambda state: agent.abort() if state.phase == boundary else None)
                self.assertEqual((await self.wait(key))["type"], "cancelled")
                self.assertEqual(model.await_count, 1 if boundary == "tool_execution_end" else 2)
        self.assertEqual((await self.call("draft.list", documentId=self.key))["completed"], 0)

    async def test_failed_transaction_rolls_back_candidates_and_progress(self):
        self.db.execute("""CREATE TEMP TRIGGER fail_commit BEFORE INSERT ON completed_sections
                            BEGIN SELECT RAISE(ABORT, 'blocked'); END""")
        card = dict(front="x", back="x", category="x", quote="aa")
        with patch.object(OpenAICompatible, "complete", side_effect=[
                batch(tool("read_document")), batch(tool("save_drafts", "s", cards=[card]))]):
            failed = await self.wait(await self.start(self.generate))
            self.assertEqual(failed["type"], "failed")
        state = await self.call("draft.list", documentId=self.key)
        self.assertEqual((state["completed"], state["total"]), (0, 0))
        self.assertEqual([e["type"] for e in self.events], ["started", "failed"])

    async def test_next_input_is_frozen_only_after_committed_progress(self):
        learning = self.tasks.learning
        material = learning.services.material({k: v for k, v in self.generate.items() if k != "kind"})
        seen = []

        def progress(completed, total):
            self.assertFalse(self.db.in_transaction)
            self.assertEqual(material.completed, completed)
            seen.append((completed, total))
            if completed < total:
                job.steering.update(new_id(), job.steering.state.revision, "next section only")

        replies = [batch(tool("read_document")), answer({"cards": []}), answer({"cards": []})]
        with patch.object(learning.services, "material", return_value=material), \
                patch.object(OpenAICompatible, "complete", side_effect=replies) as model:
            job = learning.prompt("test", "cards.generate", {})
            await job.execute(progress)
            instructions = [json.loads(entry.args[0].messages[1].content)["request"]
                            for entry in model.await_args_list]
        self.assertEqual(instructions, ["只问 RDB", "只问 RDB", "next section only"])
        self.assertEqual(seen, [(1, 2), (2, 2)])
        self.assertIsNone(job.steering.state.next_step)

    async def test_steer_only_between_sections_and_never_into_the_next_job(self):
        entered, resume = asyncio.Event(), asyncio.Event()
        requests = []

        async def chat(request):
            data = json.loads(request.messages[1].content)
            requests.append(data["request"])
            if len(requests) == 1:
                entered.set()
                await resume.wait()
                return batch(tool("read_document"))
            if data["section"].get("partial") and len(request.messages) == 2:
                return batch(tool("read_document"))
            if data["progress"]["current"] == 3:
                self.assertIsNone((await self.call("task.steering", **target))["nextSection"])
                with self.assertRaises(Failure):
                    await self.call("task.steer", **dict(command, operationId=new_id(), expectedRevision=7))
            return answer({"cards": []})

        doc = await self.call("document.import", title="三段", text="x" * 3800 + "\n\n" + "y" * 3800 + "\n\nend")
        params = dict(self.generate, documentId=doc["id"])
        with patch.object(OpenAICompatible, "complete", side_effect=chat):
            key = await self.start(params)
            target = dict(taskId=key, documentId=doc["id"])
            await asyncio.wait_for(entered.wait(), 2)
            state = await self.call("task.steering", **target)
            self.assertEqual(state, dict(active="只问 RDB", pending=None, revision=1, nextSection=2))
            command = dict(target, operationId=new_id(), expectedRevision=1, instruction="考 AOF")
            receipt = await self.call("task.steer", **command)
            self.assertEqual(receipt["pending"], "考 AOF")
            for wrong in [dict(instruction="更改"), dict(operationId=new_id()), dict(documentId=self.key),
                          dict(taskId=new_id()), dict(instruction="📚" * 251), dict(tool="read")]:
                with self.assertRaises(Failure):
                    await self.call("task.steer", **{**command, **wrong})
            for revision, value in [(2, ""), (3, None), (4, "后续方向")]:
                result = await self.call("task.steer", **dict(command, operationId=new_id(),
                                                               expectedRevision=revision, instruction=value))
                self.assertEqual(result["pending"], value)
            self.assertEqual(await self.call("task.steer", **command), receipt)
            self.assertEqual((await self.call("task.steering", **target))["pending"], "后续方向")
            resume.set()
            self.assertEqual((await self.wait(key))["type"], "completed")
        self.assertEqual(requests, ["只问 RDB"] * 2 + ["后续方向"] * 3)
        with self.assertRaises(Failure):
            await self.call("task.steer", **command)

    async def test_cancel_drops_pending_direction_and_grade_cannot_steer(self):
        async def blocked(request):
            await asyncio.Event().wait()

        with patch.object(OpenAICompatible, "complete", side_effect=blocked):
            key = await self.start(self.generate)
            grade = await self.start(self.grade)
            await asyncio.sleep(0)
            with self.assertRaises(Failure):
                await self.call("task.steering", taskId=grade, documentId=self.key)
            target = dict(taskId=key, documentId=self.key)
            snapshot = await self.call("task.steering", **target)
            await self.call("task.steer", **target, expectedRevision=snapshot["revision"],
                            operationId=new_id(), instruction="不要沿用")
            await self.call("task.cancel", taskId=key)
            with self.assertRaises(Failure):
                await self.call("task.steering", **target)
            another = await self.start(self.generate)
            fresh = await self.call("task.steering", taskId=another, documentId=self.key)
            self.assertEqual((fresh["active"], fresh["pending"]), ("只问 RDB", None))
