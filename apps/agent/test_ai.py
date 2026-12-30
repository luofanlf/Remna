"""These tests run with only ai/ and the Python standard library."""
import asyncio
import json
import unittest
from unittest.mock import patch

from ai import (Done, TextDelta, ToolCallDelta, Model, ModelError, ModelRequest, ModelResponse, TextMessage, Tool,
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
            mime = "text/event-stream" if data.startswith(b"data: ") else "application/json"
            writer.write((f"HTTP/1.1 {status} status\r\nLocation: /other\r\nContent-Type: {mime}\r\n"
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
        for body in (b'{', b'{"choices": [], "choices": [{"message":{"content":"ok"}}]}', b'\xff',
                     b'{"choices":[{"message":{"content":"\\ud83d"}}]}'):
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


def frame(delta, reason=None):
    item = {"choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
    return b"data: " + json.dumps(item, ensure_ascii=False).encode(errors="backslashreplace") + b"\r\n\r\n"


END = b"data: [DONE]\n\n"


class StreamTest(Loopback):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.log = []
        self.client = OpenAICompatible(self.base, Model("mock", supports_stream=True), "", usage_log=self.log)
        self.events = []
        self.request = ModelRequest((TextMessage("user", "hi"),), (Tool("ping", "", {}),),
                                    on_delta=self.events.append)
        self.blocks = []
        self.closed = asyncio.Event()

    async def receive(self, reader, writer):
        try:
            header = await reader.readuntil(b"\r\n\r\n")
            length = next(int(h.split(b":")[1]) for h in header.splitlines()
                          if h.lower().startswith(b"content-length:"))
            self.requests.append((header, json.loads(await reader.readexactly(length))))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\r\n")
            for block in self.blocks:
                if block is None:
                    await reader.read()
                    self.closed.set()
                    return
                if block == b"":
                    await self.release.wait()
                writer.write(block)
                await writer.drain()
                await asyncio.sleep(0)
        except OSError:
            pass
        finally:
            writer.close()

    async def test_first_text_before_end_and_one_usage(self):
        data = b": keepalive\r\n\r\n" + frame({"role": "assistant", "reasoning_content": "private"})
        data += frame({"content": "答📚"}).replace(b'{"choices":', b'{\ndata: "choices":')
        self.blocks = [bytes([byte]) for byte in data] + [
            b"", frame({"content": "案"}, "stop"), b'data: {"usage":{"total_tokens":9},"choices":[]}\n\n', END]
        events = self.client.stream(self.request)
        try:
            first = await asyncio.wait_for(events.__anext__(), 2)
            self.assertEqual(first, TextDelta("答📚"))
            self.assertEqual(self.log, [])
            self.assertIn(b"text/event-stream", self.requests[0][0])
            self.assertIs(self.requests[0][1]["stream"], True)
        finally:
            self.release.set()
        rest = [item async for item in events]
        self.assertEqual(rest, [TextDelta("案"), Done(ModelResponse(
            "答📚案", stop_reason="stop", usage=Usage(total_tokens=9)))])
        self.assertEqual(self.log, [Usage(total_tokens=9)])
        self.assertEqual(len(self.requests), 1)

    async def test_split_emoji_in_feedback_and_interleaved_tool_calls(self):
        def start(index):
            return {"index": index, "id": str(index), "type": "function",
                    "function": {"name": "ping", "arguments": '{"x":"\ud83d'}}

        self.blocks = [
            frame({"content": "回答\ud83d", "tool_calls": [start(0), start(1)]}),
            frame({"content": "", "tool_calls": [{"index": 1, "function": {"arguments": '\udcda"}'}}]}),
            frame({"content": "\ude00好", "tool_calls": [
                {"index": 0, "function": {"arguments": '\ude80"}'}}]}, "tool_calls"), END]
        result = await self.client.complete(self.request)
        self.assertEqual(result.content, "回答😀好")
        self.assertEqual(result.tool_calls, (ToolCall("0", "ping", {"x": "🚀"}),
                                             ToolCall("1", "ping", {"x": "📚"})))
        self.assertEqual(self.events, [TextDelta("回答"), ToolCallDelta(0, '{"x":"'), ToolCallDelta(1, '{"x":"'),
                                       ToolCallDelta(1, '📚"}'), TextDelta("😀好"), ToolCallDelta(0, '🚀"}')])
        self.assertEqual(len(self.requests), 1)

    async def test_invalid_surrogates_never_finish_or_cross_channels(self):
        call = {"index": 0, "id": "a", "type": "function", "function": {"name": "ping", "arguments": "{}"}}
        cases = [
            [frame({"content": "x\ud83d"}, "stop")],
            [frame({"content": "\ude00"}, "stop")],
            [frame({"content": "\ud83d"}), frame({"content": "x\ude00"}, "stop")],
            [frame({"content": "ok", "other": "\ud83d"}, "stop")],
            [frame({"tool_calls": [dict(call, function={"name": "ping", "arguments": "{}\ud83d"})]}, "tool_calls")],
            [frame({"content": "\ud83d"}), frame({"tool_calls": [
                dict(call, function={"name": "ping", "arguments": '{"x":"\ude00"}'})]}, "tool_calls")],
        ]
        for blocks in cases:
            self.blocks = blocks + [END]
            with self.assertRaises(ModelError):
                await self.client.complete(self.request)
        self.assertEqual(len(self.requests), len(cases))

    async def test_interleaved_arguments(self):
        def part(index, text):
            return {"index": index, "function": {"arguments": text}}

        self.blocks = [frame({"tool_calls": [
            {"index": i, "id": str(i), "type": "function", "function": {"name": "ping", "arguments": "{"}}
            for i in (1, 0)]}), frame({"tool_calls": [part(0, "}"), part(1, '"x":2}')]}, "tool_calls"), END]
        result = await self.client.complete(self.request)
        self.assertEqual(result.tool_calls, (ToolCall("0", "ping", {}), ToolCall("1", "ping", {"x": 2})))
        self.assertEqual(self.events, [ToolCallDelta(1, "{"), ToolCallDelta(0, "{"),
                                       ToolCallDelta(0, "}"), ToolCallDelta(1, '"x":2}')])
        self.assertEqual(self.log, [None])

    async def test_invalid_streams_never_finish_or_retry(self):
        valid = frame({"content": "ok"}, "stop")
        call = {"index": 0, "id": "a", "type": "function", "function": {"name": "ping", "arguments": "{"}}
        cases = [[valid], [END], [valid, valid, END], [frame({"content": "ok"}), END],
                 [frame({"refusal": "private"}), END], [frame({}, "length"), END],
                 [b"data: broken\n\n", END], [b'data: {"error":{}}\n\n', END],
                 [frame({"tool_calls": [call]}, "tool_calls"), END],
                 [frame({"tool_calls": [dict(call, index=-1)]}), END],
                 [frame({"tool_calls": [dict(call, function={"arguments": "x"*4097})]}), END]]
        for self.blocks in cases:
            with self.assertRaises(ModelError):
                await self.client.complete(self.request)
        self.assertEqual(len(self.requests), len(cases))
        self.assertEqual(self.log, [None] * len(cases))
        with patch.object(transport, "MAX_REPLY", 10), self.assertRaises(ModelError):
            self.blocks = [valid, END]
            await self.client.complete(self.request)

    async def test_abort_and_deadline_close_active_socket(self):
        self.blocks = [frame({"content": "partial"}), None]
        events = self.client.stream(self.request)
        self.assertEqual(await events.__anext__(), TextDelta("partial"))
        await events.aclose()
        await asyncio.wait_for(self.closed.wait(), 2)
        self.closed.clear()
        with patch.object(transport, "TIMEOUT", 0.2), self.assertRaises(ModelError) as error:
            await self.client.complete(self.request)
        self.assertEqual(error.exception.reason, "timeout")
        await asyncio.wait_for(self.closed.wait(), 2)
        self.assertEqual(self.log, [None, None])
