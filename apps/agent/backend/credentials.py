"""Short-lived, endpoint-bound grants over a dedicated socket inherited from Electron."""
import asyncio
import json
import re
import socket
from urllib.parse import urlsplit

from ai import Model
from ai.openai_compatible import OpenAICompatible

from .errors import Failure, check, require
from .inputs import fields, identifier, new_id, text

UNAVAILABLE = -32010
CHANNEL_TIMEOUT = -32014
CHANNEL_CLOSED = -32015
REQUEST_SECONDS = 10
LIMIT = 65536


def address(value):
    require(isinstance(value, str) and 0 < len(value) <= 2048 and value.isascii())
    require(not re.search(r"[\x00-\x20\x7f\\?#]", value))
    url = urlsplit(value)
    host = url.hostname
    require(host and url.username is None and url.password is None)
    require(url.scheme == "https" or
            url.scheme == "http" and host in ("127.0.0.1", "::1", "localhost"))
    require(re.fullmatch("[a-zA-Z0-9.:-]+", host))
    name = "[" + host + "]" if ":" in host else host
    if url.port is not None and url.port != (443 if url.scheme == "https" else 80):
        require(url.port > 0)
        name += ":" + str(url.port)
    require(not any(part in (".", "..") for part in url.path.lower().replace("%2e", ".").split("/")))
    return url.scheme + "://" + name + url.path.rstrip("/")


class NativeChannel:
    def __init__(self, fd, instance):
        self.socket = socket.socket(fileno=fd)
        self.socket.setblocking(False)
        self.instance = instance
        self.lock = asyncio.Lock()
        self.pending = None

    async def _exchange(self, request):
        loop = asyncio.get_running_loop()
        data = json.dumps(request, ensure_ascii=False).encode() + b"\n"
        await loop.sock_sendall(self.socket, data)
        buf = bytearray()
        while len(buf) <= LIMIT:
            part = await loop.sock_recv(self.socket, 8192)
            if not part:
                break
            buf.extend(part)
            if b"\n" in part and len(buf) <= LIMIT:
                reply = json.loads(buf.decode())
                if reply.get("id") == request["id"] and reply.get("instanceId") == self.instance:
                    return reply.get("result")
                break
        raise ValueError

    async def request(self, kind, op, **params):
        packet = dict(params, kind=kind, op=op, id=new_id(), instanceId=self.instance)
        # wait_for can swallow a simultaneous caller cancellation on Python 3.9–3.11.
        operation = asyncio.create_task(self._serialized(packet))
        try:
            done, _ = await asyncio.wait((operation,), timeout=REQUEST_SECONDS)
            if not done:
                raise Failure(CHANNEL_TIMEOUT, "Credential channel timed out")
            result = operation.result()
        finally:
            if not operation.done():
                operation.cancel()
        if not isinstance(result, dict):
            if self.socket.fileno() < 0:
                raise Failure(CHANNEL_CLOSED, "Credential channel closed")
            raise Failure(UNAVAILABLE, "Credentials unavailable")
        return result

    async def _serialized(self, packet):
        async with self.lock:
            # A timeout or cancellation only stops the caller. Drain the previous
            # frame (including partial reads) before sending another request.
            if self.pending is not None:
                await asyncio.shield(self.pending)
            if self.socket.fileno() < 0:
                return None
            self.pending = asyncio.create_task(self._round_trip(packet))
            return await asyncio.shield(self.pending)

    async def _round_trip(self, packet):
        try:
            return await self._exchange(packet)
        except (OSError, ValueError, AttributeError, RecursionError):
            self.socket.close()
            return None
        finally:
            self.pending = None

    def close(self):
        if self.pending is not None:
            self.pending.cancel()
        self.socket.close()


class Settings:
    def __init__(self, channel):
        self.channel = channel

    async def stored(self, kind):
        require(kind in ("text", "speech"))
        if not self.channel:
            raise Failure(UNAVAILABLE, "Credentials unavailable")
        record = await self.channel.request(kind, "read")
        fields(record, "base model hasKey version", "stream")
        require("stream" not in record or (kind == "text" and type(record["stream"]) is bool))
        require(type(record["hasKey"]) is bool and isinstance(record["version"], str) and record["version"])
        require(isinstance(record["base"], str) and isinstance(record["model"], str))
        return record

    async def read(self, p):
        fields(p, "kind")
        return self.public(await self.stored(p["kind"]))

    @staticmethod
    def public(record):
        return {k: record[k] for k in ("base", "model", "hasKey", "stream") if k in record}

    @staticmethod
    def parameters(record, update, purpose):
        base = address(update["base"])
        model = text(update["model"], 150)
        require("\r" not in model and "\n" not in model)
        params = dict(version=record["version"], base=base, model=model, purpose=purpose)
        if "keyRef" in update:
            params["keyRef"] = identifier(update["keyRef"])
        elif record["hasKey"]:
            check(base == record["base"])
        return params

    async def save(self, p):
        fields(p, "kind base model", "keyRef stream")
        kind = p["kind"]
        require("stream" not in p or (kind == "text" and type(p["stream"]) is bool))
        record = await self.stored(kind)
        params = self.parameters(record, p, "save")
        if kind == "text" and not p.get("stream", True):
            params["stream"] = False
        result = await self.channel.request(kind, "save", **params)
        return self.public(result)

    async def text_client(self, purpose, *, update=None, version=None, usage_log=None):
        record = await self.stored("text")
        base, name, key = await self._resolve(record, "text", purpose, update, version)
        stream = purpose == "chat" and record.get("stream", True)
        return OpenAICompatible(base, Model(name, supports_stream=stream), key, usage_log=usage_log)

    async def resolve(self, kind, purpose, update=None, version=None):
        return await self._resolve(await self.stored(kind), kind, purpose, update, version)

    async def _resolve(self, record, kind, purpose, update, version):
        if version is not None:
            check(record["version"] == version)
        params = self.parameters(record, update if update is not None else record, purpose)
        result = await self.channel.request(kind, "resolve", **params)
        key = result.get("key")
        require(isinstance(key, str) and len(key) <= 4096 and key.isascii()
                and all(32 <= ord(c) <= 126 for c in key))
        check(not (record["hasKey"] and "keyRef" not in params and not key))
        return params["base"], params["model"], key
