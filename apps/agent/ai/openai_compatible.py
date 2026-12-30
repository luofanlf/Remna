"""OpenAI Chat Completions wire format. One send per complete(), no retry policy."""
from typing import Optional

from .codec import decode, encode
from .errors import ModelError
from .transport import Exchange
from .types import (Message, Model, ModelRequest, ModelResponse, TextMessage, Tool,
                    ToolCall, ToolResult, Usage)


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


class OpenAICompatible:
    """Bind a trusted endpoint for the duration of a request or capability probe."""

    def __init__(self, base: str, model: Model, key: str, *,
                 usage_log: Optional[list[Optional[Usage]]] = None):
        self.base = base
        self.model = model
        self._key = key
        self._usage_log = usage_log

    async def _send(self, request: ModelRequest, **options):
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
        exchange = Exchange()
        usage = None
        try:
            result = await exchange.request(self.base + "/chat/completions", self._key,
                                            "application/json", encode(payload).encode())
            usage = _usage(result.get("usage"))
        finally:
            # Count even cancelled, failed or rejected replies, but never a local preflight failure.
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
                or not isinstance(calls, list) or (calls and not request.tools)
                or (reason == "tool_calls" and not calls)
                or (content is not None and not isinstance(content, str))
                or (content is None and not calls)):
            raise ModelError()
        return content, calls, reason, usage

    async def complete(self, request: ModelRequest) -> ModelResponse:
        content, calls, reason, usage = await self._send(request)
        parsed = tuple(_tool_call(item, request.max_argument_units) for item in calls)
        stop = "tool_use" if parsed else "stop" if reason == "stop" else "unknown"
        return ModelResponse(content, parsed, stop, usage)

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
