"""These tests run with only ai/ and the Python standard library."""
import asyncio
import json
import unittest
from unittest.mock import patch

from ai import (Model, ModelError, ModelRequest, ModelResponse, TextMessage, Tool,
                ToolCall, ToolResult, Usage, transport)
from ai.openai_compatible import OpenAICompatible


class Loopback(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.requests = []
        self.replies = []
        self.received = asyncio.Event()
        self.release = asyncio.Event()
        self.status = 200
        self.body = {}
        self.slow = False
        server = await asyncio.start_server(self.receive, "127.0.0.1", 0)
        self.addCleanup(server.close)
        self.base = "http://127.0.0.1:%d/v1" % server.sockets[0].getsockname()[1]

    async def receive(self, reader, writer):
        header = await reader.readuntil(b"\r\n\r\n")
        length = next(int(h.split(b":")[1]) for h in header.splitlines()
                      if h.lower().startswith(b"content-length:"))
        self.requests.append((header, await reader.readexactly(length)))
        self.received.set()
        try:
            if self.slow:
                await self.release.wait()
            status, body = self.replies.pop(0) if self.replies else (self.status, self.body)
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            writer.write((f"HTTP/1.1 {status} status\r\nLocation: /other\r\n"
                          f"Content-Length: {len(data)}\r\n\r\n").encode() + data)
            await writer.drain()
        except OSError:
            pass
        finally:
            writer.close()


class ModelTest(Loopback):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.log = []
        self.client = OpenAICompatible(self.base, Model("mock"), "test-only", usage_log=self.log)
        self.messages = (TextMessage("system", "只用中文"), TextMessage("user", "温度\n是多少？"))
        self.plain = ModelRequest(self.messages)
        self.tools = (Tool("weather", "天气", {"type": "object"}),)
        self.request = ModelRequest(self.messages, self.tools)
        self.call = {"id": "t", "type": "function",
                     "function": {"name": "weather", "arguments": '{"city":"北京"}'}}

    async def test_round_trip(self):
        self.body = {"choices": [{"finish_reason": "tool_calls", "message": {
            "content": "查询", "tool_calls": [self.call]}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}}
        result = await self.client.complete(self.request)
        self.assertEqual(result, ModelResponse("查询", (ToolCall("t", "weather", {"city": "北京"}),),
                                               "tool_use", Usage(5, 2, 7)))
        self.body = {"choices": [{"finish_reason": "stop", "message": {"content": "晴\n10°C"}}]}
        history = self.messages + (result, ToolResult("t", "10°C"))
        final = await self.client.complete(ModelRequest(history, self.tools))
        self.assertEqual(final, ModelResponse("晴\n10°C", stop_reason="stop"))
        self.assertEqual(self.log, [Usage(5, 2, 7), None])
        header, body = self.requests[-1]
        self.assertIn(b"Authorization: Bearer test-only", header)
        self.assertNotIn(b"test-only", body)
        payload = json.loads(body)
        self.assertEqual(payload["messages"], [
            {"role": "system", "content": "只用中文"}, {"role": "user", "content": "温度\n是多少？"},
            {"role": "assistant", "content": "查询", "tool_calls": [self.call]},
            {"role": "tool", "tool_call_id": "t", "content": "10°C"}])
        self.assertEqual(payload["tools"][0]["function"]["name"], "weather")
        self.assertEqual(set(payload), {"messages", "tools", "model"})

    async def test_optional_usage_and_missing_reason(self):
        for raw, expected in [
            ({"prompt_tokens": 0}, Usage(input_tokens=0)),
            ({"prompt_tokens": True, "completion_tokens": -5, "total_tokens": 7}, Usage(total_tokens=7)),
            ({"prompt_tokens": "4", "total_tokens": 1.5}, None), (None, None),
        ]:
            self.body = {"choices": [{"message": {"content": "OK"}}], "usage": raw}
            result = await self.client.complete(self.plain)
            self.assertEqual(result.stop_reason, "unknown")
            self.assertEqual(result.usage, expected)
            self.assertEqual(self.log[-1], expected)
        self.assertEqual(len(self.log), len(self.requests))

    async def test_no_tool_execution_from_partial_or_invalid_replies(self):
        for choice in [
            {"message": {"tool_calls": [self.call]}, "finish_reason": "length"},
            {"message": {"content": "{}", "refusal": "private"}},
            {"message": {"content": "{}"}, "finish_reason": "tool_calls"},
            {"message": {"content": "{}"}, "finish_reason": "unknown"},
            {"message": {"function_call": {"name": "bad"}}},
            {"message": {"tool_calls": [{}]}},
            {"message": {"tool_calls": [self.call, dict(self.call, extra="bad")]}},
        ]:
            self.body = {"choices": [choice], "usage": {"prompt_tokens": 4}}
            with self.assertRaises(ModelError) as failed:
                await self.client.complete(self.request)
            self.assertNotIn("private", str(failed.exception))
            self.assertEqual(self.log[-1], Usage(input_tokens=4))
        self.body = {"choices": [{"message": {"tool_calls": [self.call]}}]}
        with self.assertRaises(ModelError):
            await self.client.complete(self.plain)
        self.assertEqual(len(self.log), len(self.requests))

    async def test_strict_json_and_raw_argument_budget(self):
        for args in ('{"a":1,"a":2}', '[]', '{"x":NaN}', '{"x":1e500}', ' ' * 4095 + '{}', {}):
            self.call["function"]["arguments"] = args
            self.body = {"choices": [{"message": {"tool_calls": [self.call]}}]}
            with self.assertRaises(ModelError):
                await self.client.complete(self.request)
        for body in (b'{', b'{"choices": [], "choices": [{"message":{"content":"ok"}}]}', b'\xff'):
            self.body = body
            with self.assertRaises(ModelError):
                await self.client.complete(self.plain)

    async def test_failed_requests_count_once_and_no_implicit_retry(self):
        with self.assertRaises(ModelError):
            await self.client.complete(ModelRequest(self.messages, max_message_units=1))
        self.assertEqual(self.log, [])
        self.status = 400
        with self.assertRaises(ModelError) as failed:
            await self.client.complete(self.request)
        self.assertEqual(failed.exception.status, 400)
        self.assertEqual(self.log, [None])
        self.assertEqual(len(self.requests), 1)

    async def test_timeout_and_cancel(self):
        self.slow = True
        try:
            job = asyncio.create_task(self.client.complete(self.plain))
            await asyncio.wait_for(self.received.wait(), 2)
            job.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await job
            with patch.object(transport, "TIMEOUT", 0.1), self.assertRaises(ModelError) as timed:
                await self.client.complete(self.plain)
            self.assertEqual(timed.exception.reason, "timeout")
            self.assertEqual(self.log, [None, None])
        finally:
            self.release.set()
