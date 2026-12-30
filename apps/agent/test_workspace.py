import asyncio
import json
import os
from threading import Event
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch

from agent_core import Agent, AgentRun, Policy
from agent_core.tools import prepare
from ai.openai_compatible import OpenAICompatible
from ai import Model, ModelError, ModelResponse, TextMessage, ToolCall, ToolResult
from learning_agent.files import Scan

from backend.errors import Failure
from backend.server import Backend


class WorkspaceTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.private = self.root / "profile"
        self.private.mkdir()
        self.app = Backend(self.private)
        self.app.initialize({"version": 2})
        self.addCleanup(self.app.store.db.close)
        self.learning = self.app.learning
        self.addCleanup(self.learning.bind_workspace, None)
        self.first = self.root / "甲"
        self.second = self.root / "乙"
        for path in (self.first, self.second):
            path.mkdir()
            (path / "notes.txt").write_text(path.name)

    async def call(self, method, **params):
        return await self.app.dispatch("workspace." + method, {"instanceId": self.app.instance, **params})

    async def test_selection_is_lazy_and_session_only(self):
        start = Path.cwd()
        with patch("os.scandir", side_effect=AssertionError), patch("os.listdir", side_effect=AssertionError):
            selected = await self.call("select", directory=str(self.first))
        one = self.learning.workspace
        self.assertEqual(selected, {"id": one.id, "name": "甲"})
        self.assertEqual(one.cwd, self.first)
        self.assertEqual(Path.cwd(), start)
        with one.open_root() as fd:
            self.assertTrue(os.path.samestat(os.fstat(fd), self.first.stat()))
        other = await self.call("select", directory=str(self.second))
        with self.assertRaises(PermissionError), one.open_root():
            self.fail("previous selection was not revoked")
        self.assertEqual(self.learning.workspace_tools(selected["id"]), ())
        await self.call("release", id=selected["id"])
        self.assertEqual(self.learning.workspace.cwd, self.second)
        await self.call("release", id=other["id"])
        await self.call("release", id=other["id"])
        self.assertIsNone(self.learning.workspace)
        self.assertEqual(self.learning.workspace_tools(other["id"]), ())

    async def test_invalid_root_and_replacement(self):
        link = self.root / "link"
        link.symlink_to(self.first)
        for candidate in ("relative", str(self.first / "notes.txt"), str(self.private), str(link), None):
            with self.assertRaises(Failure):
                await self.call("select", directory=candidate)
        await self.call("select", directory=str(self.first))
        self.first.rename(self.root / "old")
        self.first.mkdir()
        with self.assertRaises(PermissionError), self.learning.workspace.open_root():
            self.fail("swapped directory accepted")

    async def tools(self):
        selected = await self.call("select", directory=str(self.first))
        return self.learning.workspace_tools(selected["id"])

    async def invoke(self, name, **args):
        tools = self.learning.workspace_tools(self.learning.workspace.id)
        bindings = {tool.definition.name: tool for tool in tools}
        [(binding, call)] = prepare([ToolCall("call", name, args)], bindings, set(), set(), 1)
        return await binding.execute(call.arguments)

    async def test_model_selects_files_in_the_existing_loop(self):
        folder = self.first / "源码"
        folder.mkdir()
        file = folder / "test.py"
        file.write_text("start\n已保存的改动\nend")
        tools = await self.tools()
        self.assertEqual([b.definition.name for b in tools], ["read", "grep", "find", "ls"])
        self.assertFalse(any(key.startswith("file.") for key in self.app.methods))
        history = (TextMessage("user", "查看源码"),)
        requests = []

        async def complete(request):
            requests.append(request)
            self.assertNotIn(str(self.first), str(request))
            if len(requests) == 1:
                self.assertEqual(request.messages, history)
                return ModelResponse(None, (ToolCall("a", "ls", {}),
                                            ToolCall("b", "find", {"pattern": "**/*.py"}),
                                            ToolCall("c", "grep", {"pattern": "已保存"})), "tool_use")
            if len(requests) == 2:
                results = [msg for msg in request.messages if isinstance(msg, ToolResult)]
                self.assertEqual([r.call_id for r in results], ["a", "b", "c"])
                items = [json.loads(r.content)["items"] for r in results]
                self.assertIn("源码/", items[0])
                self.assertEqual(items[1], ["源码/test.py"])
                match = items[2][0]
                self.assertEqual(match["line"], 2)
                return ModelResponse(None, (ToolCall("d", "read", {"path": match["path"],
                                                                      "offset": 2, "limit": 1}),), "tool_use")
            result = json.loads(request.messages[-1].content)
            self.assertEqual(result, {"items": [{"line": 2, "text": "已保存的改动"}],
                                      "truncated": True, "nextOffset": 3})
            self.assertEqual(request.tools, ())
            return ModelResponse("ok")

        agent = Agent(AgentRun("run", 3, 3), complete)
        self.assertEqual((await agent.prompt(history, Policy(3, 5), tools)).content, "ok")
        self.assertEqual(len(requests), 3)
        self.assertEqual((await self.invoke("read", path="./源码/test.py", offset=3))["items"][0]["text"], "end")
        self.assertEqual((await self.invoke("grep", path="源码/test.py", pattern=".*"))["items"], [])

    async def test_provider_payload_contains_only_requested_results(self):
        tools = await self.tools()
        (self.first / "unrelated.txt").write_text("unrequested")
        exchange = AsyncMock()
        read = {"type": "function", "id": "lookup",
                "function": {"name": "read", "arguments": '{"path":"notes.txt"}'}}
        exchange.request.side_effect = [
            {"choices": [{"finish_reason": "tool_calls", "message": {"tool_calls": [read]}}]},
            {"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]},
        ]
        model = OpenAICompatible("https://example.invalid", Model("mock"), "fake", exchange_factory=lambda: exchange)
        agent = Agent(AgentRun("mock", 2, 2), model.complete)
        await agent.prompt((TextMessage("user", "看笔记"),), Policy(2, 3), tools)
        first, second = [json.loads(call.args[3]) for call in exchange.request.await_args_list]
        self.assertEqual(first["messages"], [{"role": "user", "content": "看笔记"}])
        self.assertEqual([row["function"]["name"] for row in first["tools"]], ["read", "grep", "find", "ls"])
        last = second["messages"][-1]
        self.assertEqual((last["role"], last["tool_call_id"]), ("tool", "lookup"))
        self.assertEqual(json.loads(last["content"])["items"], [{"line": 1, "text": "甲"}])
        self.assertNotIn("unrequested", str(second))
        self.assertNotIn(str(self.first), str((first, second)))

    async def test_output_limits_and_no_file_read_during_listing(self):
        await self.tools()
        (self.first / "long").write_text("内容" * 200 + "\n" + ("match\n" * 400))
        with patch.object(Scan, "contents", side_effect=AssertionError):
            await self.invoke("ls")
            await self.invoke("find", pattern="*.py")
        matches = await self.invoke("grep", pattern="match")
        self.assertTrue(matches["truncated"])
        self.assertLessEqual(len(matches["items"]), 200)
        self.assertLess(len(json.dumps(matches, separators=(",", ":")).encode()), 8200)
        read = await self.invoke("read", path="long", offset=2)
        self.assertEqual((read["truncated"], read["nextOffset"]), (True, 202))
        self.assertEqual(await self.invoke("read", path="missing"), {"error": "unavailable"})

    async def test_direct_read_and_no_call(self):
        tools = await self.tools()
        model = AsyncMock(side_effect=[ModelResponse("no tools"), ModelResponse(None, (
            ToolCall("a", "read", {"path": "notes.txt"}),), "tool_use"), ModelResponse("ok")])
        agent = Agent(AgentRun("test", 3, 3), model)
        messages = (TextMessage("user", "学习"),)
        with patch.object(Scan, "run", side_effect=AssertionError):
            await agent.prompt(messages, Policy(2, 3), tools)
        (self.first / "notes.txt").write_text("new value")
        await agent.prompt(messages, Policy(2, 3), tools)
        self.assertIn("new value", model.await_args.args[0].messages[-1].content)

    async def test_reject_malformed_calls_before_any_tool_executes(self):
        tools = await self.tools()
        for args in ({"path": "../乙/notes.txt"}, {"path": str(self.second)}, {"path": "a/../../b"},
                     {"path": "notes.txt", "offset": 0}, {"path": "notes.txt", "limit": True},
                     {"path": "notes.txt", "cwd": "."}, {"path": ".env.local"}, {"path": "key.pem"}):
            model = AsyncMock(return_value=ModelResponse(None, (ToolCall("a", "ls", {}),
                                                              ToolCall("b", "read", args)), "tool_use"))
            agent = Agent(AgentRun("test", 2, 2), model)
            with patch.object(Scan, "run", side_effect=AssertionError), self.assertRaises(ModelError):
                await agent.prompt((TextMessage("user", "test"),), Policy(2, 3), tools)
            self.assertEqual(model.await_count, 1)

    async def test_ignore_private_and_binary_data_and_never_follow_links(self):
        await self.tools()
        (self.first / "leak").symlink_to(self.second)
        (self.first / "alias").symlink_to(self.second / "notes.txt")
        os.link(self.second / "notes.txt", self.first / "other")
        (self.first / "private").mkdir()
        (self.first / ".gitignore").write_text("private/\n**/*.skip\n")
        (self.first / "src").mkdir()
        (self.first / "src/.ignore").write_text("/local.txt\n")
        for name in (".env", "private/info", "src/test.skip", "src/local.txt", "test.pem"):
            (self.first / name).write_text("do not return")
        (self.first / "src/opaque").write_bytes(b"do not return\x00")
        (self.first / "src/config.py").write_text('access_token = "do_not_return"')
        for path in ("private/info", "src/test.skip", "src/local.txt", "leak/notes.txt",
                     "alias", "other", "src/opaque", "src/config.py"):
            self.assertEqual(await self.invoke("read", path=path), {"error": "unavailable"})
        for method, args in [("ls", {}), ("find", {"pattern": "*"}), ("grep", {"pattern": "return"})]:
            response = str(await self.invoke(method, **args))
            for denied in ("leak", "alias", "other", ".env", "private", "test.skip", "test.pem",
                           "src/local.txt", "do not return", "do_not_return", str(self.first)):
                self.assertNotIn(denied, response, method)
        await self.call("select", directory=str(self.root))
        self.assertNotIn("profile/", (await self.invoke("ls"))["items"])
        self.assertEqual(await self.invoke("ls", path="profile"), {"error": "unavailable"})

    async def test_revoke_before_last_request_and_cancel_during_scan(self):
        tools = await self.tools()
        reply = ModelResponse(None, (ToolCall("a", "read", {"path": "notes.txt"}),), "tool_use")
        model = AsyncMock(return_value=reply)
        agent = Agent(AgentRun("test", 2, 2), model)
        agent.subscribe(lambda s: self.learning.bind_workspace(None) if s.phase == "tool_execution_end" else None)
        messages = (TextMessage("user", "test"),)
        with self.assertRaises(PermissionError):
            await agent.prompt(messages, Policy(2, 3), tools)
        self.assertEqual(model.await_count, 1)

        tools = await self.tools()
        started, stopped = Event(), Event()

        def scan(self, action, args):
            started.set()
            if self.stopped.wait(2):
                stopped.set()
            self.check()

        agent = Agent(AgentRun("cancel", 2, 2), model)
        with patch.object(Scan, "run", scan):
            job = asyncio.create_task(agent.prompt(messages, Policy(2, 3), tools))
            self.assertTrue(await asyncio.to_thread(started.wait, 1))
            agent.abort()
            with self.assertRaises(asyncio.CancelledError):
                await job
            self.assertTrue(await asyncio.to_thread(stopped.wait, 1))
        self.assertEqual(model.await_count, 2)
