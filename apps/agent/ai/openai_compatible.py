"""OpenAI Chat Completions wire format. One send per complete(), no retry policy."""
import asyncio
from typing import AsyncIterator, Optional

from .codec import decode, encode
from .errors import ModelError
from .transport import Exchange
from .types import (Done, Message, Model, ModelEvent, ModelRequest, ModelResponse, TextDelta,
                    TextMessage, Tool, ToolCall, ToolCallDelta, ToolResult, Usage)


def _units(value):
    return len(value.encode("utf-16-le")) // 2


def _message(message: Message) -> dict:
    if isinstance(message, TextMessage):
        return {"role": message.role, "content": message.content}
    if isinstance(message, ToolResult):
        return {"role": "tool", "tool_call_id": message.call_id, "content": message.content}
    result = {"role": "assistant"}
    if message.content is not None:
        result["content"] = message.content
    if message.tool_calls:
        result["tool_calls"] = [
            {"type": "function", "id": call.id,
             "function": {"name": call.name, "arguments": encode(call.arguments)}}
            for call in message.tool_calls
        ]
    return result


def _tool_call(raw, limit: int) -> ToolCall:
    if not isinstance(raw, dict) or raw.keys() != {"type", "id", "function"}:
        raise ModelError()
    key, fn = raw["id"], raw["function"]
    if (raw["type"] != "function" or not isinstance(key, str) or not key.strip()
            or not isinstance(fn, dict) or fn.keys() != {"name", "arguments"}
            or not isinstance(fn["name"], str) or not fn["name"]
            or not isinstance(fn["arguments"], str) or _units(fn["arguments"]) > limit):
        raise ModelError()
    return ToolCall(key, fn["name"], decode(fn["arguments"]))


def _usage(raw) -> Optional[Usage]:
    if not isinstance(raw, dict):
        return None

    def count(key):
        value = raw.get(key)
        return value if type(value) is int and value >= 0 else None

    values = (count("prompt_tokens"), count("completion_tokens"), count("total_tokens"))
    return Usage(*values) if any(value is not None for value in values) else None


class _Stream:
    """Reassemble exactly one choice. Argument fragments are never executable."""

    def __init__(self, request, emit):
        self.request = request
        self.emit = emit
        self.content = []
        self.calls = {}
        self.sizes = {}
        self.pending = {}
        self.reason = None
        self.usage = None

    def _join_fragment(self, obj, field, channel):
        text = obj.get(field)
        if not isinstance(text, str) or not text:
            return
        # Some servers slice JS strings between the two UTF-16 units of a character.
        # Only hold a trailing high surrogate. All other fields remain strict UTF-8.
        high = self.pending.pop(channel, None)
        if high is not None:
            if not 0xDC00 <= ord(text[0]) <= 0xDFFF:
                raise ModelError()
            text = (high + text[0]).encode("utf-16-le", "surrogatepass").decode("utf-16-le") + text[1:]
        if 0xD800 <= ord(text[-1]) <= 0xDBFF:
            self.pending[channel] = text[-1]
            text = text[:-1]
        obj[field] = text

    def _join_fragments(self, item):
        choices = item.get("choices")
        if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
            return
        delta = choices[0].get("delta")
        if not isinstance(delta, dict):
            return
        self._join_fragment(delta, "content", None)
        calls = delta.get("tool_calls")
        if isinstance(calls, list):
            for part in calls:
                if isinstance(part, dict) and type(part.get("index")) is int and isinstance(part.get("function"), dict):
                    self._join_fragment(part["function"], "arguments", part["index"])

    async def feed(self, payload):
        item = decode(payload, normalize=self._join_fragments)
        if "error" in item:
            raise ModelError()
        self.usage = _usage(item.get("usage")) or self.usage
        choices = item.get("choices")
        if choices == [] and item.get("usage") is not None:
            return
        if (self.reason is not None or not isinstance(choices, list) or len(choices) != 1
                or not isinstance(choices[0], dict) or choices[0].get("index", 0) != 0):
            raise ModelError()
        choice = choices[0]
        delta = choice.get("delta")
        self.reason = choice.get("finish_reason")
        if self.reason == "length":
            raise ModelError(reason="truncated")
        if (not isinstance(delta, dict) or self.reason not in (None, "stop", "tool_calls")
                or delta.get("role", "assistant") != "assistant" or "function_call" in delta):
            raise ModelError()
        if delta.get("refusal"):
            raise ModelError(reason="refused")
        content = delta.get("content")
        if content is not None:
            if not isinstance(content, str):
                raise ModelError()
            if content:
                self.content.append(content)
                await self.emit(TextDelta(content))
        calls = delta.get("tool_calls")
        if calls is not None:
            if not isinstance(calls, list) or (calls and not self.request.tools):
                raise ModelError()
            for call in calls:
                await self._append(call)

    async def _append(self, part):
        if not isinstance(part, dict):
            raise ModelError()
        index, fn = part.get("index"), part.get("function", {})
        if (type(index) is not int or not 0 <= index < self.request.max_tool_calls or not isinstance(fn, dict)
                or part.get("type") not in (None, "function")):
            raise ModelError()
        call = self.calls.setdefault(index, {"function": {"arguments": []}})
        for target, key, value in ((call, "id", part.get("id")), (call, "type", part.get("type")),
                                   (call["function"], "name", fn.get("name"))):
            if value is not None:
                if not isinstance(value, str) or (key in target and target[key] != value):
                    raise ModelError()
                target[key] = value
        args = fn.get("arguments")
        if args is not None:
            if not isinstance(args, str):
                raise ModelError()
            self.sizes[index] = self.sizes.get(index, 0) + _units(args)
            if self.sizes[index] > self.request.max_argument_units:
                raise ModelError()
            if args:
                call["function"]["arguments"].append(args)
                await self.emit(ToolCallDelta(index, args))

    def finish(self):
        if (self.pending or self.reason != ("tool_calls" if self.calls else "stop")
                or set(self.calls) != set(range(len(self.calls)))):
            raise ModelError()
        calls = [self.calls[i] for i in range(len(self.calls))]
        for call in calls:
            fn = call["function"]
            fn["arguments"] = "".join(fn["arguments"])
        return {"choices": [{"message": {"content": "".join(self.content) if self.content else None,
                                         "tool_calls": calls}, "finish_reason": self.reason}]}


class OpenAICompatible:
    """Bind a trusted endpoint for the duration of a request or capability probe."""

    def __init__(self, base: str, model: Model, key: str, *,
                 usage_log: Optional[list[Optional[Usage]]] = None, exchange_factory=Exchange):
        self.base = base
        self.model = model
        self._key = key
        self._usage_log = usage_log
        self._exchange_factory = exchange_factory

    async def _send(self, request: ModelRequest, stream=None, **options):
        messages = [_message(item) for item in request.messages]
        if request.max_message_units is not None and _units(encode(messages)) > request.max_message_units:
            raise ModelError()
        payload = {"model": self.model.id, "messages": messages, **options}
        if request.tools:
            if self.model.supports_tools is False:
                raise ModelError()
            payload["tools"] = [
                {"type": "function", "function": {
                    "name": tool.name, "description": tool.description, "parameters": tool.parameters}}
                for tool in request.tools
            ]
        if stream is not None:
            payload["stream"] = True
        exchange = self._exchange_factory()
        usage = None
        try:
            result = await exchange.request(self.base + "/chat/completions", self._key,
                                            "application/json", encode(payload).encode(),
                                            stream.feed if stream else None)
            if result is None:
                result = stream.finish()
            usage = _usage(result.get("usage"))
        finally:
            # Count even cancelled, failed or rejected replies, but never a local preflight failure.
            if stream and stream.usage:
                usage = stream.usage
            if exchange.sent and self._usage_log is not None:
                self._usage_log.append(usage)

        choices = result.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            raise ModelError()
        choice = choices[0]
        message, reason = choice.get("message"), choice.get("finish_reason")
        if reason == "length":
            raise ModelError(reason="truncated")
        if not isinstance(message, dict) or reason not in (None, "stop", "tool_calls"):
            raise ModelError()
        if message.get("refusal"):
            raise ModelError(reason="refused")
        calls = message.get("tool_calls", [])
        content = message.get("content")
        if (message.get("role", "assistant") != "assistant" or "function_call" in message
                or not isinstance(calls, list) or len(calls) > request.max_tool_calls
                or (calls and not request.tools)
                or (reason == "tool_calls" and not calls)
                or (content is not None and not isinstance(content, str))
                or (content is None and not calls)):
            raise ModelError()
        return content, calls, reason, usage

    async def _response(self, request, stream=None):
        content, calls, reason, usage = await self._send(request, stream)
        parsed = tuple(_tool_call(item, request.max_argument_units) for item in calls)
        stop = "tool_use" if parsed else "stop" if reason == "stop" else "unknown"
        return ModelResponse(content, parsed, stop, usage)

    async def stream(self, request: ModelRequest) -> AsyncIterator[ModelEvent]:
        """Emit partial updates and exactly one Done, or raise without a final result."""
        if not self.model.supports_stream:
            yield Done(await self._response(request))
            return
        queue = asyncio.Queue(maxsize=16)

        async def produce():
            try:
                result = await self._response(request, _Stream(request, queue.put))
            except Exception as exc:
                await queue.put(exc)
            else:
                await queue.put(Done(result))

        task = asyncio.create_task(produce())
        try:
            while True:
                item = await queue.get()
                if isinstance(item, Exception):
                    raise item
                yield item
                if isinstance(item, Done):
                    return
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def complete(self, request: ModelRequest) -> ModelResponse:
        events = self.stream(request)
        try:
            async for event in events:
                if isinstance(event, Done):
                    return event.response
                if request.on_delta:
                    request.on_delta(event)
        finally:
            await events.aclose()
        raise ModelError()

    async def probe(self) -> tuple[bool, bool]:
        """Require plain text. JSON and tool recognition are independent, optional checks."""
        plain = ModelRequest((TextMessage("user", 'Reply with JSON {"ok":true}.'),))
        await self.complete(plain)
        try:
            content, _, _, _ = await self._send(plain, response_format={"type": "json_object"})
            structured = decode(content).get("ok") is True
        except ModelError as exc:
            if exc.reason == "timeout":
                raise
            structured = False

        ping = Tool("ping", "Connection check", {"type": "object", "properties": {}})
        request = ModelRequest((TextMessage("user", "Call ping."),), (ping,))
        try:
            # Probe only checks recognition. Never promote a partial ping to an executable call.
            _, calls, _, _ = await self._send(request, tool_choice="required")
            fn = calls[0].get("function") if calls and isinstance(calls[0], dict) else None
            recognized = isinstance(fn, dict) and fn.get("name") == "ping"
        except ModelError as exc:
            if exc.reason == "timeout":
                raise
            recognized = False
        return structured, recognized
