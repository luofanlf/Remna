"""Bounded recording transfer and independently cancellable provider operations."""
import asyncio
import base64
from uuid import UUID

from ai import ModelError

from . import speech
from .errors import Failure, check, require
from .inputs import fields, integer

MAX_AUDIO = 20000000
CHUNK = 512 * 1024


def request_id(p):
    key = p["requestId"]
    require(isinstance(key, str) and str(UUID(key)) == key)
    return key


class Operations:
    def __init__(self, settings):
        self.settings = settings
        self.active = {}
        self.uploads = {}

    def methods(self):
        return {"settings.read": self.settings.read, "settings.save": self.save,
                "settings.probe": self.probe, "operation.cancel": self.cancel,
                "speech.begin": self.begin, "speech.chunk": self.chunk,
                "speech.transcribe": self.transcribe}

    async def save(self, p):
        result = await self.settings.save(p)
        self.reset(p["kind"])
        return result

    def discard(self, key):
        upload = self.uploads.pop(key, None)
        if upload:
            upload["expiry"].cancel()
            upload["data"].clear()

    def cancel(self, p):
        fields(p, "requestId")
        key = request_id(p)
        self.discard(key)
        if key in self.active:
            self.active[key][1].cancel()

    def reset(self, kind=None):
        for key, (service, job) in list(self.active.items()):
            if not kind or service == kind:
                job.cancel()
        if kind != "text":
            for key in list(self.uploads):
                self.discard(key)

    async def run(self, p, kind, operation):
        key = request_id(p)
        check(key not in self.active and not any(service == kind for service, _ in self.active.values()))
        self.active[key] = (kind, asyncio.current_task())
        try:
            return await operation(key)
        except ModelError as exc:
            if exc.reason == "timeout":
                raise Failure(-32012, "Model timeout") from None
            raise Failure(-32011, "Model request failed") from None
        except asyncio.CancelledError:
            raise Failure(-32013, "Cancelled") from None
        finally:
            del self.active[key]

    async def probe(self, p):
        fields(p, "kind base model requestId", "keyRef")
        require(p["kind"] == "text")
        check(request_id(p) not in self.uploads)

        async def perform(_):
            client = await self.settings.text_client("probe", update=p)
            structured, tools = await client.probe()
            return " · ".join(["对话可用", "JSON 可用" if structured else "JSON 未验证",
                              "工具可用" if tools else "工具未验证"])

        return await self.run(p, "text", perform)

    async def begin(self, p):
        fields(p, "requestId total")
        total = integer(p["total"], 1, MAX_AUDIO)

        async def prepare(key):
            check(not self.uploads)
            config = await self.settings.stored("speech")
            expiry = asyncio.get_running_loop().call_later(120, self.discard, key)
            self.uploads[key] = dict(data=bytearray(), index=0, total=total, expiry=expiry,
                                     version=config["version"])

        return await self.run(p, "speech", prepare)

    def chunk(self, p):
        fields(p, "requestId index data")
        key = request_id(p)
        upload = self.uploads.get(key)
        check(upload)
        try:
            require(integer(p["index"]) == upload["index"])
            data = p["data"]
            require(isinstance(data, str) and len(data) <= ((CHUNK + 2) // 3) * 4)
            raw = base64.b64decode(data, validate=True)
            require(0 < len(raw) <= CHUNK and len(upload["data"]) + len(raw) <= upload["total"])
            upload["data"].extend(raw)
            upload["index"] += 1
        except (ValueError, Failure):
            self.discard(key)
            raise

    async def transcribe(self, p):
        fields(p, "requestId")

        async def perform(key):
            upload = self.uploads.pop(key, None)
            check(upload)
            upload["expiry"].cancel()
            audio = upload["data"]
            try:
                require(len(audio) == upload["total"])
                endpoint = await self.settings.resolve("speech", "transcribe", version=upload["version"])
                return await speech.transcribe(endpoint, audio)
            finally:
                audio.clear()

        return await self.run(p, "speech", perform)
