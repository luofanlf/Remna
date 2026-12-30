import json
import unittest
from unittest.mock import AsyncMock, Mock

from ai import ModelError
from backend import core
from backend.errors import Failure
from backend.reviews import compact
from test_storage import FIXTURES

SAMPLES = json.loads((FIXTURES.parent / "learning.json").read_text())


def tool(name, call_id="t", **params):
    return {"type": "function", "id": call_id,
            "function": {"name": name, "arguments": compact(params)}}


def answer(value):
    return {"content": compact(value)}


def batch(*calls):
    return {"tool_calls": list(calls), "content": None}


class CoreTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        sample = SAMPLES["generate"]["input"]
        self.section = sample["section"]
        self.data = {"preferred": "", "request": sample["instruction"], "section": self.section}

    def tools(self):
        return core.SectionTools(self.section, ["deck"] * 70, ["RDB" + "📚" * 200] * 10)

    async def test_prompt_and_result_pairing(self):
        first = batch(tool("read_document"), tool("list_decks", "b"),
                      tool("search_cards", "c", keyword="rdb"))
        model = AsyncMock(side_effect=[first, answer({"cards": []})])
        self.assertEqual(await core.run(core.GENERATE_CARDS, self.data, model, self.tools()), [])
        before, after = [entry.args[0] for entry in model.await_args_list]
        history = before["messages"]
        self.assertEqual(len(history), 2)
        self.assertEqual(history[1]["content"], compact(self.data))
        self.assertEqual(after["messages"][:3], history + [{"role": "assistant", **first}])
        results = after["messages"][3:]
        self.assertEqual([item["tool_call_id"] for item in results], ["t", "b", "c"])
        section, decks, fronts = [json.loads(item["content"]) for item in results]
        self.assertEqual(section, self.section)
        self.assertEqual(len(decks), 60)
        self.assertEqual(len(fronts), 8)
        self.assertTrue(all(core.size(front) <= 200 for front in fronts))

    async def test_entire_batch_validated_before_execution(self):
        valid = tool("read_document")
        for invalid in (tool("draft.accept", "x"), tool("list_decks", "x", extra="bad"),
                        tool("read_document", "x", documentId="another"), tool("list_decks"),
                        tool("read_document", "x"), tool("search_cards", "x", keyword=" ")):
            tools = self.tools()
            run = Mock()
            tools.allowed["read_document"] = ("read", {}, run)
            with self.assertRaises(Failure):
                tools.batch([valid, invalid])
            run.assert_not_called()
        with self.assertRaises(Failure):
            self.tools().batch([valid] * 7)

    async def test_repeated_id_signature_and_budget(self):
        for repeated in (tool("list_decks", "first"), tool("search_cards", "next", keyword=" RDB ")):
            model = AsyncMock(side_effect=[batch(tool("search_cards", "first", keyword="rdb")), batch(repeated)])
            with self.assertRaises(Failure):
                await core.run(core.GENERATE_CARDS, self.data, model, self.tools())
            self.assertEqual(model.await_count, 2)
        model = AsyncMock(side_effect=[batch(tool("search_cards", str(i), keyword=str(i))) for i in range(5)])
        tools = self.tools()
        with self.assertRaises(Failure):
            await core.run(core.GENERATE_CARDS, self.data, model, tools)
        self.assertEqual((model.await_count, len(tools.seen)), (5, 4))
        message = batch(tool("list_decks"))
        model = AsyncMock(return_value={**message, "content": "📚" * 16000})
        with self.assertRaises(Failure):
            await core.run(core.GENERATE_CARDS, self.data, model, self.tools())
        self.assertEqual(model.await_count, 1)

    async def test_only_first_incompatible_tool_request_can_retry(self):
        for status in (400, 422, 501):
            model = AsyncMock(side_effect=[ModelError(status), answer({"cards": []})])
            await core.run(core.GENERATE_CARDS, self.data, model, self.tools())
            self.assertEqual(model.await_count, 2)
            self.assertEqual(list(model.await_args.args[0]), ["messages"])
        for replies in ([ModelError(401)], [ModelError()], [ModelError(400), batch(tool("read_document"))],
                        [batch(tool("list_decks")), ModelError(400)], [answer({})], [{"content": "broken"}]):
            model = AsyncMock(side_effect=replies)
            with self.assertRaises((Failure, ModelError)):
                await core.run(core.GENERATE_CARDS, self.data, model, self.tools())
            self.assertEqual(model.await_count, len(replies))

    async def test_grade_one_shot_and_no_tools(self):
        for reply in (batch(tool("list_decks")), ModelError(400), answer(SAMPLES["grade"]["invalid"])):
            model = AsyncMock(side_effect=[reply])
            with self.assertRaises((Failure, ModelError)):
                await core.run(core.GRADE_ANSWER, {}, model)
            self.assertEqual(model.await_count, 1)
            self.assertNotIn("tools", model.await_args.args[0])
