"""Project defaults are not grants. Exercise the RPC, session store and real tool loop."""
from ai import ModelResponse, ToolCall
from ai.codec import decode
from backend.errors import Failure
from backend.inputs import new_id
from test_interviews import InterviewCase, ask, draft, read, selection


def search(**query):
    return ModelResponse(None, (ToolCall(new_id(), "search_cards", {"keyword": "", **query}),), "tool_use")


class ProjectTest(InterviewCase):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        await self.command("pause")
        self.other = (await self.call("deck.create", name="另一分类"))["id"]
        await self.call("card.create", deckId=self.other, front="不可见", back="未授权内容")
        self.source = await self.call("card.create", deckId=self.deck, front="进度", back="原始参考答案")

    async def save(self, **data):
        return await self.call("interview.saveProject", **{"name": "数据库", "sourceDeckId": self.deck, **data})

    async def create_session(self, project, **data):
        self.key = self.interview = new_id()
        await self.call("interview.command", action="create", sessionId=self.key, operationId=new_id(),
                        expectedRevision=0, base=self.native.base, model="text", topic="复习",
                        deckId="", projectId=project["id"], projectRevision=project["revision"], **data)
        return await self.get()

    def respond(self, request):
        ref = decode(request.messages[-1].content)["evidenceId"]
        self.refs.append(ref)
        return ask(1, ref)

    async def test_crud_stale_edits_no_path_injection_and_no_empty_source(self):
        for invalid in (dict(name=" "), dict(name="🪴"*41), dict(sourceDeckId=new_id()),
                        dict(expectedRevision=1), dict(id=new_id()), dict(directory="/"),
                        dict(workspaceId=self.ws)):
            with self.assertRaises(Failure):
                await self.save(**invalid)
        project = await self.save(sourceDeckId=None)
        self.assertEqual(project["sessionCount"], 0)
        version = dict(id=project["id"], expectedRevision=1)
        with self.assertRaises(Failure):
            await self.create_session(project)
        self.assertFalse(self.db.execute("SELECT * FROM learning_sessions WHERE id=?", (self.key,)).fetchone())
        updated = await self.save(**version)
        with self.assertRaises(Failure):
            await self.create_session(project)
        with self.assertRaises(Failure):
            await self.save(**version)
        with self.assertRaises(Failure):
            await self.call("interview.deleteProject", **version)
        await self.call("interview.deleteProject", id=updated["id"], expectedRevision=2)
        self.assertEqual(len(await self.call("interview.projects")), 1)
        self.assertFalse(self.requests)

    async def test_only_the_bound_deck_can_be_read_and_accept_requires_a_destination(self):
        project = await self.save()
        snapshot = await self.create_session(project)
        self.assertIsNone(snapshot["workspaceName"])
        self.assertEqual(snapshot["sourceDeckId"], self.deck)
        self.assertFalse(self.requests)
        for invalid in (read(), search(deckId=self.other), search(offset=-1), search(keyword="x"*81)):
            await self.run_job("next", invalid, expected="failed")
        await self.run_job("next", search(), self.respond)
        self.assertEqual([t.name for t in self.requests[-1].tools], ["search_cards"])
        self.assertNotIn("未授权内容", str(self.requests))
        await self.call("card.edit", **self.source, deckId=self.deck, front="进度", back="后来的版本")
        await self.answer(finish=True)
        report = await self.run_job("review", self.report())
        self.assertIn("原始参考答案", str(self.requests[-1]))
        self.assertNotIn("后来的版本", str(self.requests[-1]))
        batch = (await self.cards(report, dict(drafts=[draft()])))["batch"]
        self.assertFalse(self.requests[-1].tools)
        card = batch["drafts"][0]
        self.assertEqual(card["deckId"], "")
        with self.assertRaises(Failure):
            await self.command("accept", batchId=batch["id"], items=[selection(card)])
        await self.command("edit", id=card["id"], revision=1, front=card["front"],
                           back=card["back"], deckId=self.other)
        edited = (await self.get())["batch"]["drafts"][0]
        await self.command("accept", batchId=batch["id"], items=[selection(edited, True)])
        self.assertEqual(self.db.execute("SELECT count(*) FROM cards WHERE deck_id=?", (self.other,)).fetchone()[0], 2)
        self.assertFalse(self.db.execute("SELECT * FROM memory_states").fetchall())

    async def test_binding_frozen_across_settings_changes_restart_and_repeated_rounds(self):
        project = await self.save()
        snapshot = await self.create_session(project)
        await self.command("stop")
        current = await self.again()
        original = dict(sessionId=self.key, interviewId=self.key, grantId=snapshot["grantId"])
        await self.call("interview.release", **original)
        self.assertEqual((await self.get())["grantId"], current["grantId"])
        await self.command("pause")
        version = dict(id=project["id"], expectedRevision=1)
        with self.assertRaises(Failure):
            await self.call("interview.deleteProject", **version)
        updated = await self.save(**version, name="改名", sourceDeckId=self.other)
        self.assertEqual(updated["sessionCount"], 1)
        await self.close()
        self.start()
        self.assertEqual((await self.get())["project"], "改名")
        consent = dict(model="text", base=self.native.base)
        with self.assertRaises(Failure):
            await self.command("resume", **consent, sourceDeckId=self.other)
        await self.command("resume", **consent, sourceDeckId=self.deck)
        await self.run_job("next", search(), self.respond)
        self.assertNotIn("未授权内容", str(self.requests))
        await self.command("pause")
        self.assertEqual((await self.create_session(updated))["sourceDeckId"], self.other)
        rows = [r for r in await self.call("interview.list") if r["projectId"] == updated["id"]]
        self.assertEqual([r["sourceDeckId"] for r in rows], [self.other, self.deck, self.deck])
        self.assertEqual(len({r["sessionId"] for r in rows}), 2)

    async def test_dual_source_checks_directory_identity_and_never_moves_authorization(self):
        project = await self.save(workspaceId=await self.select())
        other = self.root.parent / "other" / self.project.name
        other.mkdir(parents=True)
        with self.assertRaises(Failure):
            await self.create_session(project, workspaceId=await self.select(other))
        await self.create_session(project, workspaceId=await self.select())
        await self.run_job("next", search(), self.respond)
        self.assertEqual({t.name for t in self.requests[-1].tools}, {"search_cards", "read", "ls", "grep", "find"})
        self.assertNotIn(str(self.project), "\n".join(self.db.iterdump()))
        await self.call("deck.delete", id=self.deck, moveTo=self.other)
        self.assertIsNone((await self.get())["grantId"])
        with self.assertRaises(Failure):
            await self.command("resume", sourceDeckId=self.deck, base=self.native.base, model="text",
                               workspaceId=await self.select())
        evidence = await self.call("interview.evidence", sessionId=self.key, interviewId=self.key,
                                   evidenceId=self.refs[0])
        self.assertEqual(evidence["result"]["items"][0]["back"], "原始参考答案")
        self.assertEqual(evidence["tool"], "search_cards")

    async def test_empty_source_blocks_new_questions_but_keeps_review_and_recovery(self):
        await self.create_session(await self.save())
        await self.call("card.delete", **self.source)
        with self.assertRaises(Failure):
            await self.run_job("next")
        await self.command("pause")
        consent = dict(sourceDeckId=self.deck, base=self.native.base, model="text")
        with self.assertRaises(Failure):
            await self.command("resume", **consent)
        self.assertFalse(self.requests)
        card = await self.call("card.create", deckId=self.deck, front="进度", back="原始参考答案")
        await self.command("resume", **consent)
        await self.run_job("next", search(), self.respond)
        await self.command("pause")
        await self.call("card.delete", **card)
        await self.command("resume", **consent)
        await self.answer()
        with self.assertRaises(Failure):
            await self.run_job("next")
        self.assertEqual(len(self.requests), 2)
        await self.command("stop")
        reviewed = await self.run_job("review", self.report())
        self.assertIn("原始参考答案", str(self.requests[-1]))
        with self.assertRaises(Failure):
            await self.again()
        self.assertEqual((await self.get())["revision"], reviewed["revision"])
        self.assertEqual(len(self.requests), 3)

    async def test_workspace_still_supplies_questions_when_the_deck_empties(self):
        project = await self.save(workspaceId=await self.select())
        await self.create_session(project, workspaceId=await self.select())
        await self.call("card.delete", **self.source)
        await self.question()
        await self.answer(finish=True)
        await self.again()
        await self.question()

    async def test_empty_deck_and_limited_pages(self):
        empty = (await self.call("deck.create", name="空分类"))["id"]
        with self.assertRaises(Failure):
            await self.create_session(await self.save(sourceDeckId=empty))
        for n in range(4):
            await self.call("card.create", deckId=self.deck, front=f"后端{n}", back="字"*2000)
        await self.create_session(await self.save())
        await self.run_job("next", search(keyword="后端"), search(keyword="后端", offset=3), self.respond)
        first = decode(self.requests[-2].messages[-1].content)
        second = decode(self.requests[-1].messages[-1].content)
        self.assertEqual(first["nextOffset"], 3)
        self.assertEqual(len(first["items"]), 3)
        self.assertTrue(all(item["partial"] and len(item["back"]) == 1200 for item in first["items"]))
        self.assertIsNone(second["nextOffset"])
        self.assertEqual(second["items"][0]["front"], "后端3")
