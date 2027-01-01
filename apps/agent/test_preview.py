"""Provisional learning feedback must never become the authority for a review."""
import asyncio
import json
import unittest

from ai import ModelError, ModelResponse, TextDelta, ToolCallDelta
from agent_core import Agent, AgentRun
from learning_agent import actions
from learning_agent.preview import GradePreview, MAX_PREFIX, snapshot


class PreviewTest(unittest.IsolatedAsyncioTestCase):
    def test_every_split_including_unicode_and_escapes(self):
        value = dict(verdict="correct", suggestedRating="good", covered=['a"b', "汉字"],
                     feedback='答"案\\\n📚好', missing=["甲"], errors=["乙"])
        safe = {k: v for k, v in value.items() if k not in ("verdict", "suggestedRating")}
        for ascii_only in (True, False):
            raw = json.dumps(value, ensure_ascii=ascii_only)
            for i in range(len(raw)):
                result = snapshot(raw[:i])
                if result:
                    self.assertEqual(set(result), set(safe))
                    self.assertTrue(safe["feedback"].startswith(result["feedback"]))
                    for key in ("covered", "missing", "errors"):
                        self.assertEqual(result[key], safe[key][:len(result[key])])
                    json.dumps(result, ensure_ascii=False).encode()
            self.assertEqual(snapshot(raw), safe)
        self.assertEqual(snapshot('{"feedback":"已答')["feedback"], "已答")
        self.assertEqual(snapshot('{"covered":["完整","不完整')["covered"], ["完整"])
        self.assertEqual(snapshot('{"suggestedRating":null,"feedback":"ok')["feedback"], "ok")

    def test_never_read_nested_invalid_or_oversized_fields(self):
        for raw in ('{"private":{"feedback":"secret"}}', '{"verdict":"feedback", "suggestedRating":"good"}',
                    '{"errors":[{"feedback":"secret"}]}', '{"feedback":"a","feedback":"b"}',
                    '{"feedback":"\\udddd"}', '{"covered":["' + "📚" * 501 + '"]}',
                    '{"feedback":"' + "x" * 3001, '{"errors":' + json.dumps(["x"] * 31) + '}'):
            self.assertIsNone(snapshot(raw))

    async def test_throttle_coalesces_and_discards_trailing_text(self):
        results = []
        preview = GradePreview(results.append)
        preview.append('{"feedback":"one')
        for i in range(100):
            preview.append("x")
        self.assertEqual(len(results), 1)
        await asyncio.sleep(0.08)
        self.assertEqual(results[-1]["feedback"], "one" + "x" * 100)
        preview.append("after")
        preview.close()
        await asyncio.sleep(0.08)
        self.assertEqual(len(results), 2)
        limited = GradePreview(results.append)
        limited.append(" " * MAX_PREFIX + '{"feedback":"x')
        self.assertEqual(len(results), 2)

    async def test_only_text_to_skill_and_no_partial_success(self):
        results, states = [], []

        async def complete(request):
            request.on_delta(ToolCallDelta(0, '{"feedback":"secret"}'))
            request.on_delta(TextDelta('{"feedback":"临时'))
            return ModelResponse('{"feedback":"unfinished')

        agent = Agent(AgentRun("test", 1, 1), complete)
        agent.subscribe(states.append)
        with self.assertRaises(ModelError):
            await actions.grade(agent, {}, dict, results.append)
        self.assertEqual([x["feedback"] for x in results], ["临时"])
        self.assertEqual([state.phase for state in states].count("message_update"), 2)
        self.assertNotIn("临时", str(states))
        self.assertNotIn("secret", str(states))
