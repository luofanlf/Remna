"""Run with just ai, agent_core and the standard library."""
import asyncio
from dataclasses import FrozenInstanceError, replace
import unittest
from unittest.mock import AsyncMock, Mock

from agent_core import Agent, AgentRun, Binding, Policy
from ai import ModelError, ModelResponse, TextMessage, Tool, ToolCall, ToolResult, Usage


INPUT = (TextMessage("user", "temperature"),)
POLICY = Policy(3, 2)
FAHRENHEIT = Binding(Tool("convert", "C to F", {
    "properties": {"c": {"type": "number"}}, "required": ["c"]
}), lambda args: args["c"] * 1.8 + 32)


def invoke(key, value):
    return ToolCall(key, "convert", {"c": value})


def calls(*items):
    return ModelResponse(None, items, "tool_use", Usage(input_tokens=4))


class AgentTest(unittest.IsolatedAsyncioTestCase):
    async def test_reuse_inspect_and_unsubscribe(self):
        first = calls(invoke("a", 0), invoke("b", 100))
        answer = ModelResponse("ok", usage=Usage(total_tokens=10))
        model = AsyncMock(side_effect=[first, answer, answer])
        agent = Agent(AgentRun("a", 3, 3), model)
        events = []
        agent.subscribe(lambda state: 1 / 0)
        remove = agent.subscribe(events.append)
        self.assertEqual(await agent.prompt(INPUT, POLICY, (FAHRENHEIT,)), answer)
        self.assertEqual(model.await_args.args[0].messages,
                         (*INPUT, first, ToolResult("a", "32.0"), ToolResult("b", "212.0")))
        self.assertEqual([s.phase for s in events], [
            "agent_start", "turn_start", "message_start", "message_end",
            "tool_execution_start", "tool_execution_end", "tool_execution_start", "tool_execution_end",
            "turn_end", "turn_start", "message_start", "message_end", "turn_end", "agent_end"])
        self.assertEqual(events[-1].usage, (first.usage, answer.usage))
        self.assertNotIn("temperature", str(events))
        with self.assertRaises(FrozenInstanceError):
            agent.state.pending = 3
        remove()
        await agent.prompt(INPUT, POLICY)
        self.assertNotEqual(agent.state.call_id, events[-1].call_id)
        self.assertEqual(len(events), 14)
        self.assertEqual((agent.run.turns, agent.run.attempts), (3, 3))
        self.assertEqual(agent.state.usage, (answer.usage,))
        self.assertEqual(len(agent.run.usage_log), 3)
        self.assertEqual(agent.run.token_counts(), {
            "input_tokens": (4, 2), "output_tokens": (None, 3), "total_tokens": (20, 1),
        })
        with self.assertRaises(ModelError):
            await agent.prompt(INPUT, POLICY)
        self.assertEqual(model.await_count, 3)

    async def test_context_projection_and_pair_integrity(self):
        context = ({"ui": "private", "selected": "safe"}, "revoked")
        policy = replace(POLICY, transform_context=lambda rows: [rows[0]["selected"]],
                         convert_to_llm=lambda rows: (TextMessage("user", rows[0]),))
        model = AsyncMock(return_value=ModelResponse("fine"))
        agent = Agent(AgentRun("ctx", 5, 5), model)
        await agent.prompt(context, policy)
        self.assertEqual(model.await_args.args[0].messages, (TextMessage("user", "safe"),))
        first = calls(invoke("a", 1), invoke("b", 2))
        for history in [(first,), (ToolResult("b", "1"),),
                        (first, ToolResult("b", "1"), ToolResult("a", "2"))]:
            with self.assertRaises(ModelError):
                await agent.prompt(history, POLICY)
        self.assertEqual(model.await_count, 1)

    async def test_preflight_and_failure_cleanup(self):
        def refuse(call):
            if call.id == "b":
                raise ModelError()

        execute = Mock(return_value=12)
        tool = replace(FAHRENHEIT, execute=execute)
        for other in (ToolCall("x", "missing", {}), ToolCall("x", "convert", {"c": 4, "x": 5}),
                      invoke("b", 3), invoke("a", 4), invoke("x", 1), invoke("c", True)):
            model = AsyncMock(return_value=calls(invoke("a", 1), other))
            agent = Agent(AgentRun("test", 3, 3), model)
            with self.assertRaises(ModelError):
                await agent.prompt(INPUT, replace(POLICY, before_tool_call=refuse), (tool,))
            self.assertEqual(agent.state.error, "failed")
        execute.assert_not_called()
        model = AsyncMock(return_value=calls(invoke("a", 1)))
        agent = Agent(AgentRun("test", 3, 3), model)
        with self.assertRaises(ValueError):
            await agent.prompt(INPUT, replace(POLICY, after_tool_call=Mock(side_effect=ValueError)), (tool,))
        self.assertEqual((model.await_count, execute.call_count), (1, 1))

    async def test_terminal_and_mixed_calls(self):
        final = replace(FAHRENHEIT, terminal=True)
        model = AsyncMock(side_effect=[calls(invoke("a", 0), invoke("b", 1)), calls(invoke("a", 0))])
        agent = Agent(AgentRun("demo", 3, 3), model)
        with self.assertRaises(ModelError):
            await agent.prompt(INPUT, POLICY, (final,))
        result = await agent.prompt(INPUT, POLICY, (final,))
        self.assertEqual(result.tool_calls, (invoke("a", 0),))
        self.assertEqual((agent.state.pending, model.await_count), (0, 2))

    async def test_parallel_abort_and_busy(self):
        entered = asyncio.Event()

        async def block(request):
            entered.set()
            await asyncio.sleep(10)

        first = Agent(AgentRun("first", 2, 2), block)
        second = Agent(AgentRun("second", 1, 1), AsyncMock(return_value=ModelResponse("done")))
        events = []
        first.subscribe(events.append)
        job = asyncio.create_task(first.prompt(INPUT, POLICY))
        await asyncio.wait_for(entered.wait(), 1)
        with self.assertRaises(ModelError):
            await first.prompt(INPUT, POLICY)
        first.abort()
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(job, 1)
        self.assertEqual((await second.prompt(INPUT, POLICY)).content, "done")
        self.assertEqual([s.error for s in events if s.phase == "agent_end"], ["cancelled"])
        self.assertEqual(first.run.usage_log, [])
        self.assertEqual(second.run.usage_log, [None])
