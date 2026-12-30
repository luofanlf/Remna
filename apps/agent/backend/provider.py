"""Text completion and capability detection."""
import json

from ai import ModelError
from ai.codec import decode
from ai.transport import request


async def chat(endpoint, payload):
    base, model, key = endpoint
    body = json.dumps({**payload, "model": model}, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode()
    result = await request(base + "/chat/completions", key, "application/json", body)
    choices = result.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise ModelError()
    choice = choices[0]
    message = choice.get("message")
    if (not isinstance(message, dict) or choice.get("finish_reason") not in (None, "stop", "tool_calls")
            or message.get("role", "assistant") != "assistant" or message.get("refusal")
            or "function_call" in message):
        raise ModelError()
    calls = message.get("tool_calls", [])
    if (not isinstance(calls, list) or (calls and not payload.get("tools"))
            or (choice.get("finish_reason") == "tool_calls" and not calls)
            or (message.get("content") is not None and not isinstance(message["content"], str))):
        raise ModelError()
    return {k: message[k] for k in ("content", "tool_calls") if k in message}


async def probe(endpoint):
    messages = [{"role": "user", "content": 'Reply with JSON {"ok":true}.'}]
    plain = await chat(endpoint, {"messages": messages})
    if not isinstance(plain.get("content"), str):
        raise ModelError()
    try:
        reply = await chat(endpoint, {"messages": messages, "response_format": {"type": "json_object"}})
        structured = decode(reply.get("content")).get("ok") is True
    except ModelError as exc:
        if exc.reason == "timeout":
            raise
        structured = False
    tools = [{"type": "function", "function": {
        "name": "ping", "description": "Connection check", "parameters": {"type": "object", "properties": {}}
    }}]
    try:
        reply = await chat(endpoint, {"messages": [{"role": "user", "content": "Call ping."}],
                                      "tools": tools, "tool_choice": "required"})
        calls = reply["tool_calls"][0]["function"]["name"] == "ping"
    except (ModelError, TypeError, IndexError, KeyError) as exc:
        if isinstance(exc, ModelError) and exc.reason == "timeout":
            raise
        calls = False
    return " · ".join(["对话可用", "JSON 可用" if structured else "JSON 未验证",
                      "工具可用" if calls else "工具未验证"])
