import json
import unittest
from unittest.mock import AsyncMock, Mock

from ai import ModelError, ModelResponse, ToolCall
from backend.inputs import size
from agent_core import Agent, AgentRun
from learning_agent import actions
from learning_agent.tools import Section
from backend.errors import Failure
from backend.reviews import compact, validate_feedback
from test_storage import FIXTURES

SAMPLES = json.loads((FIXTURES.parent / "learning.json").read_text())


def tool(name, call_id="t", **params):
    return ToolCall(call_id, name, params)


def answer(value):
    return ModelResponse(compact(value))


def batch(*calls):
    return ModelResponse(None, calls, "tool_use")


def generate(model, section):
    return actions.generate(Agent(AgentRun("test", 5, 6), model), section)


class LearningActionsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        sample = SAMPLES["generate"]["input"]
        self.section = sample["section"]
        self.data = {"preferred": "", "request": sample["instruction"], "section": self.section}

    def tools(self):
        return Section(self.section, 0, 1, "", self.data["request"], lambda: ["deck"] * 70,
                       lambda _: ["RDB" + "📚" * 200] * 10, lambda: None)

    async def test_prompt_and_result_pairing(self):
        first = batch(tool("read_document"), tool("list_decks", "b"),
                      tool("search_cards", "c", keyword="rdb"))
        model = AsyncMock(side_effect=[first, answer({"cards": []})])
        self.assertEqual(await generate(model, self.tools()), [])
        before, after = [entry.args[0] for entry in model.await_args_list]
        history = before.messages
        self.assertEqual(len(history), 2)
        self.assertEqual(json.loads(history[1].content), {**self.data, "progress": self.tools().progress()})
        self.assertEqual(after.messages[:3], history + (first,))
        results = after.messages[3:]
        self.assertEqual([item.call_id for item in results], ["t", "b", "c"])
        section, decks, fronts = [json.loads(item.content) for item in results]
        self.assertEqual(section, self.section)
        self.assertEqual(len(decks), 60)
        self.assertEqual(len(fronts), 8)
        self.assertTrue(all(size(front) <= 200 for front in fronts))

    async def test_entire_batch_validated_before_execution(self):
        valid = tool("read_document")
        for invalid in (tool("draft.accept", "x"), tool("list_decks", "x", extra="bad"),
                        tool("read_document", "x", documentId="another"), tool("list_decks"),
                        tool("read_document", "x"), tool("search_cards", "x", keyword=" ")):
            run = Mock()
            tools = self.tools()
            tools.after = run
            with self.assertRaises(ModelError):
                await generate(AsyncMock(return_value=batch(valid, invalid)), tools)
            run.assert_not_called()
        with self.assertRaises(ModelError):
            await generate(AsyncMock(return_value=batch(*([valid] * 7))), self.tools())

    async def test_repeated_id_signature_and_budget(self):
        for repeated in (tool("list_decks", "first"), tool("search_cards", "next", keyword=" RDB ")):
            model = AsyncMock(side_effect=[batch(tool("search_cards", "first", keyword="rdb")), batch(repeated)])
            with self.assertRaises(ModelError):
                await generate(model, self.tools())
            self.assertEqual(model.await_count, 2)
        model = AsyncMock(side_effect=[batch(tool("search_cards", str(i), keyword=str(i))) for i in range(5)])
        search = Mock(return_value=[])
        tools = self.tools()
        tools.search = search
        with self.assertRaises(ModelError):
            await generate(model, tools)
        self.assertEqual((model.await_count, search.call_count), (5, 4))
        self.assertEqual(model.await_args.args[0].tools, ())

    async def test_only_first_incompatible_tool_request_can_retry(self):
        for status in (400, 422, 501):
            model = AsyncMock(side_effect=[ModelError(status), answer({"cards": []})])
            await generate(model, self.tools())
            self.assertEqual(model.await_count, 2)
            self.assertEqual(model.await_args.args[0].tools, ())
            self.assertEqual(model.await_args.args[0].max_message_units, 32000)
        for replies in ([ModelError(401)], [ModelError()], [ModelError(400), batch(tool("read_document"))],
                        [batch(tool("list_decks")), ModelError(400)], [answer({})], [ModelResponse("broken")]):
            model = AsyncMock(side_effect=replies)
            with self.assertRaises((Failure, ModelError)):
                await generate(model, self.tools())
            self.assertEqual(model.await_count, len(replies))

    async def test_grade_one_shot_and_no_tools(self):
        for reply in (batch(tool("list_decks")), ModelError(400), answer(SAMPLES["grade"]["invalid"])):
            model = AsyncMock(side_effect=[reply])
            with self.assertRaises((Failure, ModelError)):
                await actions.grade(Agent(AgentRun("test", 1, 1), model), {}, validate_feedback)
            self.assertEqual(model.await_count, 1)
            self.assertEqual(model.await_args.args[0].tools, ())
