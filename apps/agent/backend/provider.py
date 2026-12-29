"""OpenAI-compatible HTTP. No environment proxies, redirects or implicit retries."""
import asyncio
import http.client
import json
import os
import socket
import ssl
import threading
from urllib.parse import urlsplit

from .backup import unique_object
from .errors import Failure
from .inputs import new_id, text

TIMEOUT = 45
MAX_REPLY = 4 * 1024 * 1024


class ModelError(Failure):
    def __init__(self, status=None, reason="invalid"):
        super().__init__(-32011, "Model request failed")
        self.status = status
        self.reason = "http" if status else reason


def decode(value):
    try:
        data = json.loads(value, object_pairs_hook=unique_object)
        json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        if isinstance(data, dict):
            return data
    except (TypeError, ValueError, RecursionError, OverflowError):
        pass
    raise ModelError()


class Exchange:
    """One synchronous stdlib connection in a worker. Cancellation shuts down its socket."""
    def __init__(self):
        self.cancelled = threading.Event()
        self.sock = None

    def abort(self):
        self.cancelled.set()
        sock = self.sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def post(self, url, key, content_type, body):
        target = urlsplit(url)
        if target.scheme == "https":
            context = ssl.create_default_context()
            if os.path.isfile("/etc/ssl/cert.pem"):
                context.load_verify_locations("/etc/ssl/cert.pem")
            conn = http.client.HTTPSConnection(target.hostname, target.port, timeout=TIMEOUT, context=context)
        else:
            conn = http.client.HTTPConnection(target.hostname, target.port, timeout=TIMEOUT)
        try:
            conn.connect()
            self.sock = conn.sock
            if self.cancelled.is_set():
                raise ModelError()
            headers = {"Content-Type": content_type, "Accept": "application/json"}
            if key:
                headers["Authorization"] = "Bearer " + key
            conn.request("POST", target.path, body, headers)
            with conn.getresponse() as reply:
                if not 200 <= reply.status < 300:
                    raise ModelError(reply.status)
                raw = reply.read(MAX_REPLY + 1)
                if len(raw) > MAX_REPLY or reply.length:
                    raise ModelError()
                return decode(raw.decode("utf-8"))
        finally:
            self.sock = None
            conn.close()


async def request(url, key, content_type, body):
    call = Exchange()
    try:
        return await asyncio.wait_for(asyncio.to_thread(call.post, url, key, content_type, body), TIMEOUT)
    except (asyncio.TimeoutError, socket.timeout):
        raise Failure(-32012, "Model timeout") from None
    except (OSError, http.client.HTTPException):
        raise ModelError(reason="network") from None
    except ValueError:
        raise ModelError() from None
    finally:
        call.abort()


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
    except ModelError:
        structured = False
    tools = [{"type": "function", "function": {
        "name": "ping", "description": "Connection check", "parameters": {"type": "object", "properties": {}}
    }}]
    try:
        reply = await chat(endpoint, {"messages": [{"role": "user", "content": "Call ping."}],
                                      "tools": tools, "tool_choice": "required"})
        calls = reply["tool_calls"][0]["function"]["name"] == "ping"
    except (ModelError, TypeError, IndexError, KeyError):
        calls = False
    return " · ".join(["对话可用", "JSON 可用" if structured else "JSON 未验证",
                      "工具可用" if calls else "工具未验证"])


async def transcribe(endpoint, audio):
    base, model, key = endpoint
    boundary = new_id()
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{model}\r\n'
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="answer.webm"\r\n'
            'Content-Type: audio/webm\r\n\r\n').encode() + audio + f"\r\n--{boundary}--\r\n".encode()
    result = await request(base + "/audio/transcriptions", key, "multipart/form-data; boundary=" + boundary, body)
    try:
        return text(result.get("text"), 20000)
    except Failure:
        raise ModelError() from None
