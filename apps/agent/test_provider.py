import asyncio
import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from ai import ModelError, Usage, transport
from agent_core import Agent, AgentRun
from learning_agent import actions
from learning_agent.tools import Section
from backend.credentials import address
from backend.errors import Failure
from backend.inputs import new_id
from backend.operations import CHUNK, MAX_AUDIO
from backend.server import Backend
from test_ai import Loopback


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


class ProviderTest(Loopback):
    async def asyncSetUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app = Backend(Path(folder.name))
        self.app.initialize({"version": 2})
        self.addCleanup(self.app.store.db.close)
        await super().asyncSetUp()
        self.body = {"text": "  回答  "}
        self.native = Native(self.base)
        self.app.operations.settings.channel = self.native
        self.addCleanup(self.app.operations.reset)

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

    async def test_probe(self):
        self.body = {"choices": [{"message": {"content": '{"ok":true}'}}]}
        result = await self.call("settings.probe", kind="text", requestId=new_id(),
                                 base=self.base, model="probe")
        self.assertEqual(result, dict(chat=True, json=True, tools=False))
        self.assertEqual(len(self.requests), 3)
        for header, body in self.requests:
            self.assertIn(b"POST /v1/chat/completions ", header)
            self.assertIn(b"Bearer synthetic-test-only", header)
            self.assertNotIn(b"synthetic-test-only", body)
            self.assertEqual(json.loads(body)["model"], "probe")

    async def test_probe_can_verify_tools_without_json(self):
        self.replies = [
            (200, {"choices": [{"message": {"content": "OK"}}]}),
            (400, {}),
            (200, {"choices": [{"message": {"tool_calls": [{"function": {"name": "ping"}}]}}]})
        ]
        result = await self.call("settings.probe", kind="text", requestId=new_id(),
                                 base=self.base, model="probe")
        self.assertEqual(result, dict(chat=True, json=False, tools=True))
        self.assertEqual(len(self.requests), 3)

    async def test_failed_chat_probe_stops_before_optional_checks(self):
        self.status = 401
        with self.assertRaises(Failure) as failure:
            await self.call("settings.probe", kind="text", requestId=new_id(), base=self.base, model="probe")
        self.assertEqual(failure.exception.code, -32011)
        self.assertEqual(len(self.requests), 1)

    def section(self):
        return Section({"location": "1", "text": "x" * 3800}, 0, 1, "", "", list, lambda _: [], lambda: None)

    async def test_compatibility_retry_counts_both_requests(self):
        self.replies = [(422, {}), (200, {
            "choices": [{"message": {"content": '{"cards":[]}'}}],
            "usage": {"completion_tokens": 5},
        })]
        usage = []
        client = await self.app.operations.settings.text_client("chat", usage_log=usage)
        result = await actions.generate(Agent(AgentRun("test", 5, 6), client.complete), self.section())
        self.assertEqual(result, [])
        first, second = [json.loads(body) for _, body in self.requests]
        self.assertEqual([tool["function"]["name"] for tool in first.pop("tools")],
                         ["list_decks", "read_document", "search_cards", "get_document_progress", "save_drafts"])
        self.assertIs(first["stream"], True)
        self.assertIs(second["stream"], True)
        self.assertNotIn("tools", second)
        self.assertTrue(json.loads(first["messages"][1]["content"])["section"]["partial"])
        self.assertEqual(json.loads(second["messages"][1]["content"])["section"], self.section().source)
        self.assertEqual(usage, [None, Usage(output_tokens=5)])

    async def test_serialized_history_limit_before_second_send(self):
        self.body = {"choices": [{"message": {
            "content": "📚" * 16000, "tool_calls": [
                {"type": "function", "id": "a", "function": {"name": "list_decks", "arguments": "{}"}}
            ]}}]}
        client = await self.app.operations.settings.text_client("chat")
        with self.assertRaises(ModelError):
            await actions.generate(Agent(AgentRun("test", 5, 6), client.complete), self.section())
        self.assertEqual(len(self.requests), 1)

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
