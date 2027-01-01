"""Use real task receipts, a temporary store and scripted model responses."""
import asyncio
from unittest.mock import patch

from ai import ModelError
from backend.errors import Failure
from backend.inputs import new_id
from test_interviews import InterviewCase, draft


def document_draft(front="REdis  进度", quote="aa"):
    return dict(front=front, back="解释", category="笔记", quote=quote)


class FollowUpTest(InterviewCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.tasks = self.app.tasks
        self.follow = self.tasks.follow_ups
        doc = await self.call("document.import", title="笔记", text="a" * 3800 + "\n\n资料")
        self.document = doc["id"]

    async def launch(self, *replies, interview=None, action="cards"):
        self.replies = list(replies)
        self.parent = new_id()
        if interview:
            self.scope = dict(sessionId=self.key, interviewId=self.interview, grantId=interview["grantId"])
            args = dict(kind="interview", action=action, expectedRevision=interview["revision"])
            if action == "cards":
                args.update(reportId=interview["report"]["reportId"],
                            reportVersion=interview["report"]["version"], pointIds=["p1"])
        else:
            self.scope = dict(documentId=self.document)
            args = dict(kind="cards.generate", preferred="", instruction="")
        await self.call("task.start", taskId=self.parent, **self.scope, **args)
        self.target = dict(taskId=self.parent, **self.scope)

    async def reserve(self, revision=0, action="checkDuplicates"):
        command = dict(self.target, operationId=new_id(), expectedRevision=revision, action=action)
        receipt = await self.call("task.followUp", **command)
        self.assertEqual(await self.call("task.followUp", **command), receipt)
        self.query = dict(self.target, childTaskId=receipt["childTaskId"])
        return receipt

    async def wait(self, expected="completed"):
        while self.tasks.workers:
            await asyncio.gather(*self.tasks.workers, return_exceptions=True)
        status = await self.call("task.status", taskId=self.parent)
        self.assertEqual(status["type"], expected, status)
        self.assertNotIn("matches", status)
        return status

    async def status(self):
        return await self.call("task.followUpStatus", **self.query)

    async def test_success_after_last_section_only_and_no_recursive_or_stale_requests(self):
        await self.call("card.create", deckId=self.deck, front="redis\t进度", back="旧卡")
        self.app.learning.services.drafts.save(self.document, 0, [document_draft("以前的段")])
        await self.launch(dict(cards=[document_draft(quote="资料")]))
        first = await self.reserve()
        self.assertEqual(first, await self.reserve(1))
        self.assertEqual((await self.status())["status"], "queued")
        for bad in (dict(documentId="f"*64), dict(taskId=first["childTaskId"]),
                    dict(action="delete"), dict(expectedRevision=0), dict(instruction="extra")):
            command = dict(self.target, operationId=new_id(), expectedRevision=1, action="checkDuplicates")
            with self.assertRaises(Failure):
                await self.call("task.followUp", **{**command, **bad})
        with patch.object(self.follow, "_document", wraps=self.follow._document) as scan:
            await self.wait()
            self.assertEqual(scan.await_count, 1)
            state = await self.status()
            self.assertEqual(state["checked"], 1)
            self.assertEqual(state["matches"][0]["duplicates"], ["项目"])
            self.assertEqual(await self.status(), state)
            self.assertEqual(scan.await_count, 1)
        self.assertEqual(len(self.requests), 1)
        with self.assertRaises(Failure):
            await self.reserve(1)
        with self.assertRaises(Failure):
            await self.call("task.followUpStatus", **dict(self.query, documentId="a"*64))
        self.assertEqual((await self.call("library.list"))["total"], 1)
        await self.call("deck.rename", id=self.deck, name="新分类")
        self.assertEqual((await self.status())["status"], "cancelled")

    async def test_repeated_reservation_withdrawal_and_empty_success(self):
        self.app.learning.services.drafts.save(self.document, 0, [])
        await self.launch(dict(cards=[]))
        first = await self.reserve()
        await self.call("task.cancel", taskId=first["childTaskId"])
        self.assertEqual((await self.status())["status"], "cancelled")
        self.assertIsNone((await self.reserve(1, None))["childTaskId"])
        again = await self.reserve(2)
        self.assertNotEqual(first["childTaskId"], again["childTaskId"])
        self.assertEqual((await self.status())["status"], "queued")
        with patch.object(self.follow, "_run") as run:
            await self.wait()
            self.assertEqual((await self.status())["status"], "empty")
            run.assert_not_called()

    async def test_partial_failure_or_cancel_does_not_run_or_replay(self):
        from test_core import batch, tool
        await self.launch(batch(tool("read_document")), dict(cards=[document_draft()]), ModelError())
        await self.reserve()
        with patch.object(self.follow, "_run") as run:
            await self.wait("failed")
            self.assertEqual((await self.status())["status"], "cancelled")
            self.assertEqual((await self.call("draft.list", **self.scope))["completed"], 1)
            await self.launch()
            await self.reserve()
            await self.call("task.cancel", taskId=self.parent)
            await self.wait("cancelled")
            self.assertEqual((await self.status())["status"], "cancelled")
            await self.launch(dict(cards=[document_draft("重试", "资料")]))
            await self.wait()
            run.assert_not_called()

    async def test_check_can_fail_or_be_cancelled_after_parent_terminal(self):
        report = await self.reviewed()
        started = asyncio.Event()

        async def block(*args):
            self.assertEqual(self.tasks.latest[self.parent]["type"], "completed")
            started.set()
            await asyncio.Event().wait()

        with patch.object(self.follow, "_interview", side_effect=block):
            await self.launch(dict(drafts=[draft()]), interview=report)
            await self.reserve()
            await asyncio.wait_for(started.wait(), 2)
            self.assertEqual((await self.status())["status"], "running")
            await self.call("task.cancel", taskId=self.query["childTaskId"])
            await self.wait()
            self.assertEqual((await self.status())["status"], "cancelled")
        with patch.object(self.follow, "_interview", side_effect=RuntimeError):
            await self.launch(dict(drafts=[draft()]), interview=await self.get())
            await self.reserve()
            await self.wait()
            self.assertEqual((await self.status())["status"], "failed")
        saved = await self.get()
        self.assertEqual(saved["sessionInfo"]["pending"], 2)
        manual = await self.call("draft.check", sessionId=self.key, interviewId=self.interview,
                                 batchId=saved["batch"]["id"])
        self.assertEqual(manual["checked"], 1)
        self.assertEqual(manual["matches"][0]["duplicates"], ["项目"])

    async def test_changed_draft_cannot_be_checked_on_behalf_of_original_request(self):
        await self.launch(dict(drafts=[draft()]), interview=await self.reviewed())
        await self.reserve()
        original = self.follow._interview

        async def edit_first(*args):
            batch = (await self.get())["batch"]
            d = batch["drafts"][0]
            await self.command("edit", id=d["id"], revision=d["revision"],
                               deckId=d["deckId"], front="已更新", back="已更新")
            return await original(*args)

        with patch.object(self.follow, "_interview", side_effect=edit_first):
            await self.wait()
        self.assertEqual((await self.status())["status"], "failed")
        self.assertEqual((await self.get())["batch"]["drafts"][0]["front"], "已更新")

    async def test_wrong_stage_grant_batch_and_revocation(self):
        await self.launch(interview=await self.get(), action="next")
        with self.assertRaises(Failure):
            await self.reserve()
        await self.call("task.cancel", taskId=self.parent)
        await self.wait("cancelled")
        s = await self.reviewed()
        await self.launch(self.report(), interview=s, action="review")
        with self.assertRaises(Failure):
            await self.reserve()
        await self.wait()
        await self.launch(dict(drafts=[draft()]), interview=await self.get())
        for k in self.scope:
            with self.assertRaises(Failure):
                wrong = {**self.target, k: new_id()}
                await self.call("task.followUp", **wrong, operationId=new_id(),
                                expectedRevision=0, action="checkDuplicates")
        await self.reserve()
        await self.wait()
        batch = (await self.get())["batch"]
        self.assertEqual((await self.status())["batchId"], batch["id"])
        with self.assertRaises(Failure):
            await self.call("draft.check", sessionId=self.key, interviewId=new_id(), batchId=batch["id"])
        await self.command("pause")
        with self.assertRaises(Failure):
            await self.status()

    async def test_edited_document_selection_rechecked_atomically(self):
        docs = self.app.learning.services.drafts
        docs.save(self.document, 0, [document_draft(), document_draft("不同")])
        scope = dict(documentId=self.document)
        rows = (await self.call("draft.list", **scope))["cards"]
        cards = [dict(id=row["id"], front=front, category=row["category"])
                 for row, front in zip(rows, ["redis  ABC", " Redis\tAbC "])]
        bad = dict(cards[0], id=new_id())
        with self.assertRaises(Failure):
            await self.call("draft.check", **scope, cards=[bad])
        result = await self.call("draft.check", **scope, cards=cards)
        self.assertEqual(len(result["matches"]), 2)
        edits = [dict(c, back="编辑") for c in cards]
        edits[0]["allowDuplicate"] = True
        with self.assertRaises(Failure):
            await self.call("draft.accept", **scope, cards=edits)
        self.assertEqual((await self.call("library.list"))["total"], 0)
        edits[1]["allowDuplicate"] = True
        self.assertEqual((await self.call("draft.accept", **scope, cards=edits))["added"], 2)
        self.assertEqual((await self.call("draft.accept", **scope, cards=edits))["added"], 0)
