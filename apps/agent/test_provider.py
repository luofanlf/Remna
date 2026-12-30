import asyncio
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from ai import ModelError, transport
from backend import provider
from backend.credentials import address
from backend.errors import Failure
from backend.inputs import new_id
from backend.operations import CHUNK, MAX_AUDIO
from backend.server import Backend


class Native:
    def __init__(self, base):
        self.base = base
        self.version = "1"
        self.permitted = True

    async def request(self, kind, op, **params):
        if op == "read":
            return dict(base=self.base, model=kind, hasKey=True, version=self.version)
        if not self.permitted or params["version"] != self.version:
            raise Failure(-32010, "Denied")
        return {"key": "synthetic-test-only"}


class ProviderTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = Backend(Path(folder.name))
        self.app.initialize({"version": 2})
        self.addCleanup(self.app.store.db.close)
        self.requests = []
        self.received = asyncio.Event()
        self.release = asyncio.Event()
        self.status = 200
        self.body = {"text": "  回答  "}
        self.slow = False
        server = await asyncio.start_server(self.receive, "127.0.0.1", 0)
        self.addCleanup(server.close)
        self.base = "http://127.0.0.1:%d/v1" % server.sockets[0].getsockname()[1]
        self.native = Native(self.base)
        self.app.operations.settings.channel = self.native
        self.addCleanup(self.app.operations.reset)

    async def receive(self, reader, writer):
        header = await reader.readuntil(b"\r\n\r\n")
        length = next(int(h.split(b":")[1]) for h in header.splitlines()
                      if h.lower().startswith(b"content-length:"))
        self.requests.append((header, await reader.readexactly(length)))
        self.received.set()
        try:
            if self.slow:
                await self.release.wait()
            data = json.dumps(self.body).encode()
            writer.write((f"HTTP/1.1 {self.status} status\r\nLocation: /other\r\n"
                          f"Content-Length: {len(data)}\r\n\r\n").encode() + data)
            await writer.drain()
        except OSError:
            pass
        finally:
            writer.close()

    async def call(self, method, **params):
        return await self.app.dispatch(method, {"instanceId": self.app.instance, **params})

    async def upload(self, data=b"webm"):
        key = new_id()
        await self.call("speech.begin", requestId=key, total=len(data))
        for index, start in enumerate(range(0, len(data), CHUNK)):
            await self.call("speech.chunk", requestId=key, index=index,
                            data=base64.b64encode(data[start:start+CHUNK]).decode())
        return key

    async def test_settings_and_endpoint(self):
        self.assertEqual(address("HTTPS://Example.com:443/v1/"), "https://example.com/v1")
        self.assertEqual(address("http://[::1]:99"), "http://[::1]:99")
        for url in ["https://host?a", "http://remote", "http://localhost.example",
                    "https://host#frag", "https://user@host", "https://host\\@other"]:
            with self.assertRaises(Failure):
                address(url)
        with self.assertRaises(Failure):
            await self.call("settings.save", kind="text", base="https://other", model="m")
        with self.assertRaises(Failure):
            await self.call("settings.save", kind="text", base=self.base, model="m", key="raw")
        self.assertEqual(await self.call("settings.read", kind="text"),
                         dict(base=self.base, model="text", hasKey=True))

    async def test_import_does_not_hold_database_or_block_study(self):
        import threading
        ready, release = threading.Event(), threading.Event()
        prepare = self.app.documents.prepare

        def wait_for_file(p):
            ready.set()
            release.wait(3)
            return prepare(p)

        with patch.object(self.app.documents, "prepare", wait_for_file):
            job = asyncio.create_task(self.call("document.import", title="test", text="notes"))
            try:
                self.assertTrue(await asyncio.to_thread(ready.wait, 1))
                self.assertFalse(job.done())
                self.assertFalse(self.app.store.db.in_transaction)
                self.assertEqual((await self.call("library.list"))["total"], 0)
                with self.assertRaises(Failure):
                    await self.call("backup.restore", confirm=True)
            finally:
                release.set()
            self.assertEqual((await job)["total"], 1)

    async def test_probe_and_truncated_messages(self):
        self.body = {"choices": [{"message": {"content": '{"ok":true}'}}]}
        result = await self.call("settings.probe", kind="text", requestId=new_id(),
                                 base=self.base, model="probe")
        self.assertEqual(result, "对话可用 · JSON 可用 · 工具未验证")
        self.assertEqual(len(self.requests), 3)
        for header, body in self.requests:
            self.assertIn(b"POST /v1/chat/completions ", header)
            self.assertIn(b"Bearer synthetic-test-only", header)
            self.assertNotIn(b"synthetic-test-only", body)
            self.assertEqual(json.loads(body)["model"], "probe")
        for choice in ({"message": {"content": "{}"}, "finish_reason": "length"},
                       {"message": {"tool_calls": [{}]}},
                       {"message": {"function_call": {"name": "bad"}}}):
            self.body = {"choices": [choice]}
            with self.assertRaises(ModelError):
                await provider.chat((self.base, "m", ""), {"messages": []})

    async def test_audio_and_privacy(self):
        data = b"x" * CHUNK + b"unique-audio"
        key = await self.upload(data)
        self.assertEqual(await self.call("speech.transcribe", requestId=key), "回答")
        header, body = self.requests[0]
        self.assertIn(b"POST /v1/audio/transcriptions ", header)
        self.assertIn(b"Bearer synthetic-test-only", header)
        self.assertIn(b"audio/webm", body)
        self.assertIn(data, body)
        self.assertNotIn(b"synthetic-test-only", body)
        with self.assertRaises(Failure):
            await self.call("speech.transcribe", requestId=key)
        self.assertEqual(await self.call("backup.export"), 0)
        from backend.backup import read
        backup = str(read(self.app.store.transfer / "library.remna"))
        for private in ("unique-audio", "synthetic-test-only", "回答"):
            self.assertNotIn(private, backup)

    async def test_reject_limits_order_and_changed_service(self):
        for total in (0, True, MAX_AUDIO + 1):
            with self.assertRaises(Failure):
                await self.call("speech.begin", requestId=new_id(), total=total)
        for index, data in ((1, "YQ=="), (0, "!"), (0, "YWJj"), (0, "a" * 700000)):
            key = new_id()
            await self.call("speech.begin", requestId=key, total=2)
            with self.assertRaises((Failure, ValueError)):
                await self.call("speech.chunk", requestId=key, index=index, data=data)
            self.assertFalse(self.app.operations.uploads)
        key = new_id()
        await self.call("speech.begin", requestId=key, total=1)
        with self.assertRaises(Failure):
            await self.call("speech.transcribe", requestId=key)
        key = await self.upload()
        self.native.version = "2"
        with self.assertRaises(Failure):
            await self.call("speech.transcribe", requestId=key)
        self.native.permitted = False
        with self.assertRaises(Failure):
            await self.call("speech.transcribe", requestId=await self.upload())
        self.assertFalse(self.requests)
        self.assertEqual((await self.call("library.list"))["total"], 0)

    async def test_redirect_refused_and_reply_limit(self):
        self.status = 302
        with self.assertRaises(Failure) as rejected:
            await self.call("speech.transcribe", requestId=await self.upload())
        self.assertEqual(rejected.exception.code, -32011)
        self.assertEqual(len(self.requests), 1)
        self.status = 200
        with patch.object(transport, "MAX_REPLY", 8), self.assertRaises(Failure):
            await self.call("speech.transcribe", requestId=await self.upload())

    async def test_timeout_cancel_and_offline_access(self):
        self.slow = True
        try:
            key = await self.upload()
            job = asyncio.create_task(self.call("speech.transcribe", requestId=key))
            await asyncio.wait_for(self.received.wait(), 2)
            self.assertEqual((await self.call("review.queue"))["cards"], [])
            await self.call("operation.cancel", requestId=key)
            with self.assertRaises(Failure) as cancelled:
                await asyncio.wait_for(job, 1)
            self.assertEqual(cancelled.exception.code, -32013)
            with patch.object(transport, "TIMEOUT", 0.1), self.assertRaises(Failure) as timed:
                await self.call("speech.transcribe", requestId=await self.upload())
            self.assertEqual(timed.exception.code, -32012)
        finally:
            self.release.set()
