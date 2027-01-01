"""Two actual Agent.prompt runs, no interview, database or network required."""
import asyncio
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock, patch

from agent_core import Binding
from ai import ModelError, ModelResponse, TextMessage, Tool, ToolCall, ToolResult, Usage
from learning_agent.agent import LearningAgent
from learning_agent.session import Conflict, Operation, SessionInput
from learning_agent.config import RunConfig
from learning_agent.workspace import Workspace


CONFIG = RunConfig("study", "Explain.", use_workspace=True)
ANSWER = ModelResponse("section", usage=Usage(3, 2, 5))


def request(*calls):
    return ModelResponse("I will check.", calls, "tool_use", Usage(input_tokens=15))


def dictionary(execute):
    return Binding(Tool("dictionary", "Look up a term", {
        "properties": {"term": {"type": "string"}}, "required": ["term"]
    }), execute)


LOOKUP = ToolCall("a", "dictionary", {"term": "section"})


class SessionTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.complete = AsyncMock(return_value=ANSWER)
        self.learning = LearningAgent(Mock(model=Mock(return_value=self.complete)))
        self.session = self.learning.sessions.create("study", "v1")

    def job(self, text, config=CONFIG, session=None, operation=None):
        session = session or self.session
        rev = session.head.revision
        operation = operation or Operation("op" + str(rev), rev)
        value = SessionInput(session.head.id, operation, text)
        return self.learning.prompt("run" + str(rev), config, value)

    def sent(self, index=-1):
        return self.complete.await_args_list[index].args[0].messages

    async def test_two_prompts_real_workspace_no_replay(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name).resolve()
        (root / "data").mkdir()
        project = root / "project"
        project.mkdir()
        file = project / "progress.py"
        file.write_text("save_done(section)\nupdate_progress()\n")
        workspace = Workspace(project, root / "data")
        self.learning.bind_workspace(workspace)
        session = self.learning.sessions.create("study", "v1", workspace)
        reply = request(ToolCall("a", "ls", {"path": "."}),
                        ToolCall("b", "read", {"path": file.name, "offset": 1, "limit": 1}))
        question = ModelResponse("What is the argument?")
        self.complete.side_effect = [reply, question, ANSWER, ANSWER]
        job = self.job("progress?", session=session)
        events = []
        job.agent.subscribe(events.append)
        await job.execute()
        history = [TextMessage("user", "progress?"), reply,
                   ToolResult("a", '{"items":["progress.py"],"truncated":false}'),
                   ToolResult("b", '{"items":[{"line":1,"text":"save_done(section)"}],'
                                   '"truncated":true,"nextOffset":2}'), question]
        self.assertEqual([r.message for r in session.page()], history)
        self.assertNotIn("progress.py", str(events))
        self.assertNotIn(str(project), str(session.page()))
        file.unlink()
        with patch("learning_agent.files.Scan.run", side_effect=AssertionError):
            self.assertEqual(await self.job("card count?", session=session).execute(), ANSWER)
        self.assertEqual(self.sent(), (TextMessage("system", "Explain."), *history,
                                       TextMessage("user", "card count?")))
        self.assertEqual(len(session.page()), 7)
        await self.job("different session").execute()
        self.assertEqual(len(self.sent()), 2)
        self.learning.bind_workspace(None)
        with self.assertRaises(PermissionError):
            self.job("revoked", session=session)
        self.assertEqual(len(session.page()), 7)

    async def test_generic_result_post_hook_empty_error_reused_id_and_snapshot(self):
        execute = Mock(side_effect=[[], {"error": "unavailable"}])
        config = replace(CONFIG, tools=(dictionary(execute),))
        self.complete.side_effect = [request(LOOKUP), ANSWER, request(LOOKUP), ANSWER, ANSWER]
        for text in ("first", "again", "continue"):
            await self.job(text, config).execute()
        self.assertEqual(execute.call_count, 2)
        self.assertEqual([m.content for m in self.sent() if isinstance(m, ToolResult)],
                         ["[]", '{"error":"unavailable"}'])
        ids = [c.id for m in self.sent() if isinstance(m, ModelResponse) for c in m.tool_calls]
        self.assertEqual(len(set(ids)), 2)
        self.assertEqual(ids, [m.call_id for m in self.sent() if isinstance(m, ToolResult)])
        old = self.session.page()
        self.assertEqual([r.message.call_id for r in old if isinstance(r.message, ToolResult)], ["a", "a"])
        old[1].message.tool_calls[0].arguments.clear()
        self.assertEqual(self.session.page()[1].message, request(LOOKUP))

    async def test_failed_second_tool_keeps_first_result_locally_only(self):
        second = replace(LOOKUP, id="b", arguments={"term": "next"})
        run = Mock(side_effect=["unfiltered", OSError()])
        config = replace(CONFIG, tools=(dictionary(run),), after_tool_call=lambda call, value: "safe")
        self.complete.side_effect = [request(LOOKUP, second), ANSWER]
        with self.assertRaises(OSError):
            await self.job("one", config).execute()
        rows = self.session.page()
        self.assertEqual(rows[-1].message, ToolResult("a", "safe"))
        self.assertNotIn("unfiltered", str(rows))
        await self.job("two", config).execute()
        self.assertEqual(self.sent(), (TextMessage("system", "Explain."), TextMessage("user", "one"),
                                       TextMessage("user", "two")))
        self.assertEqual(run.call_count, 2)

    async def test_failure_after_complete_group_and_retry_with_budget(self):
        execute = Mock(return_value="x" * 1000)
        config = replace(CONFIG, tools=(dictionary(execute),))
        self.complete.side_effect = [request(LOOKUP), ModelError(), ANSWER, ANSWER]
        with self.assertRaises(ModelError):
            await self.job("first", config).execute()
        await self.job("continue", config).execute()
        self.assertIn(ToolResult("a", '"' + "x" * 1000 + '"'), self.sent())
        await self.job("small", replace(config, budget=900)).execute()
        self.assertTrue(self.session.truncated)
        self.assertNotIn(request(LOOKUP), self.sent())
        self.assertFalse(any(isinstance(m, ToolResult) for m in self.sent()))
        self.assertEqual(len(self.session.page()[2].message.content), 1002)
        with self.assertRaises(ModelError):
            await self.job("too big" * 100, replace(config, budget=400)).execute()
        self.assertEqual(self.complete.await_count, 4)
        execute.assert_called_once()

    async def test_removed_capability_and_explicit_model_window(self):
        self.complete.side_effect = [request(LOOKUP), ModelResponse("secret response"),
                                     ModelResponse("dependent secret"), ANSWER]
        active = replace(CONFIG, tools=(dictionary(lambda args: "secret"),))
        await self.job("first", active).execute()
        await self.job("dependent", active).execute()
        await self.job("no permission").execute()
        self.assertNotIn("secret", str(self.sent()))
        self.assertTrue(self.session.truncated)
        with self.assertRaises(ModelError):
            await self.job("short", replace(CONFIG, context_window=2048)).execute()
        self.assertEqual(self.complete.await_count, 4)

    async def test_terminal_receipt_only_after_successful_tool(self):
        execute = Mock(return_value={"received": True})
        validate = Mock()
        terminal = replace(dictionary(execute), terminal=True)
        config = replace(CONFIG, tools=(terminal,), validate=validate)
        self.complete.return_value = request(LOOKUP)
        op = Operation("terminal", 0)
        for _ in range(2):
            self.assertEqual(await self.job("done", config, operation=op).execute(), request(LOOKUP))
        self.assertEqual(self.session.receipt(op.id).result_seq, 2)
        self.assertEqual(self.session.page()[-1].message, ToolResult("a", '{"received":true}'))
        validate.assert_called_once()
        execute.assert_called_once()

    async def test_duplicate_idempotency_and_stale_revision(self):
        op = Operation("submit", 0)
        await self.job("one", operation=op).execute()
        again = self.job("one", operation=op)
        self.assertEqual(await again.execute(), ANSWER)
        self.complete.assert_awaited_once()
        self.assertEqual(len(self.session.page()), 2)
        for operation in (op, Operation("other", 0)):
            with self.assertRaises(Conflict):
                await self.job("two", operation=operation).execute()
        with self.assertRaises(PermissionError):
            self.job("cross-purpose", replace(CONFIG, purpose="other"))

    async def test_only_one_in_flight_pause_revokes_even_if_provider_ignores_cancel(self):
        ready = asyncio.Event()

        async def delayed(request):
            ready.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                return ANSWER

        self.complete.side_effect = delayed
        task = asyncio.create_task(self.job("first").execute())
        await asyncio.wait_for(ready.wait(), 2)
        with self.assertRaises(Conflict):
            await self.job("second").execute()
        self.session.pause(Operation("pause", 1))
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual([r.message.content for r in self.session.page()], ["first"])
        self.assertEqual(self.session.head.status, "paused")

    async def test_record_failure_stops_before_effect_and_invalid_answer_not_reused(self):
        execute = Mock()
        self.complete.side_effect = [request(LOOKUP), ModelResponse("invalid"), ANSWER]
        history = self.learning.sessions.history
        commit = history.commit

        def fail(previous, head, entry, receipt):
            if entry and isinstance(entry.message, ModelResponse):
                raise OSError()
            commit(previous, head, entry, receipt)

        with patch.object(history, "commit", side_effect=fail), self.assertRaises(OSError):
            await self.job("one", replace(CONFIG, tools=(dictionary(execute),))).execute()
        execute.assert_not_called()
        with self.assertRaises(ModelError):
            await self.job("two", replace(CONFIG, validate=Mock(side_effect=ModelError()))).execute()
        await self.job("three").execute()
        self.assertNotIn("invalid", str(self.sent()))
