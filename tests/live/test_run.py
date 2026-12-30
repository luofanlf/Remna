"""Offline tests for the opt-in command. Never launch the installed Keychain sender."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import run


# Match the sender's private HTTP/1.1 interface, including chunked SSE and ordinary JSON.
SENDER = r'''#!/usr/bin/python3 -I
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
mode = (root / "mode").read_text()
assert "DEEPSEEK_API_KEY" not in os.environ
if sys.argv[1] == "check":
    sys.exit(2 if mode == "locked" else 0)
assert sys.argv[1:] == ["post"]
body = sys.stdin.buffer.read()
assert b"secret-canary" not in body
req = json.loads(body)
assert req["model"] == "deepseek-flash" and req["stream"] is True
source = json.loads(req["messages"][1]["content"])
with (root / "requests").open("a") as f:
    f.write("grade " if "response" in source else "cards ")
if mode == "denied":
    print("HTTP/1.1 401 Unauthorized\r\n\r\nsecret-canary")
    sys.exit()
if "response" in source:
    assert "tools" not in req and source["response"] == "保存当时的数据状态"
    value = dict(verdict="incorrect" if mode == "wrong" else "correct", suggestedRating="good",
                 covered=["快照"], missing=[], errors=[], feedback="secret-canary")
    event = dict(choices=[dict(delta=dict(content=json.dumps(value)), finish_reason="stop")])
    data = "data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n"
    print("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
          + f"{len(data):x}\r\n{data}\r\n0\r\n\r\n", end="")
else:
    assert source["section"]["text"].startswith("Redis 的 AOF")
    assert "save_drafts" in [item["function"]["name"] for item in req["tools"]]
    card = dict(front="AOF 记录什么？", back="写命令", category="Redis",
                quote="secret-canary" if mode == "bad-quote" else "追加记录写命令")
    func = dict(name="save_drafts", arguments=json.dumps(dict(cards=[card])))
    msg = dict(tool_calls=[dict(id="draft", type="function", function=func)])
    print("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n" +
          json.dumps(dict(choices=[dict(message=msg, finish_reason="tool_calls")])))
'''


class LiveTest(unittest.TestCase):
    def invoke(self, mode, status, requests):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            helper = root / "sender"
            helper.write_text(SENDER)
            helper.chmod(0o700)
            (root / "requests").touch()
            (root / "mode").write_text(mode)
            output = StringIO()
            with patch.object(run, "HELPER", helper), patch.object(sys, "argv", ["run.py"]), \
                    patch.dict("os.environ", DEEPSEEK_API_KEY="secret-canary"), \
                    redirect_stdout(output), redirect_stderr(output):
                code = run.main()
            self.assertNotIn("secret-canary", output.getvalue())
            self.assertEqual(code, status, output.getvalue())
            self.assertEqual((root / "requests").read_text().split(), requests)
            return output.getvalue()

    def test_both_tasks_and_no_key_in_logs(self):
        result = self.invoke("ok", 0, ["grade", "cards"])
        for expected in ("批改 通过", "首段预览", "制卡 通过", "合计 2", "无自动入库"):
            self.assertIn(expected, result)

    def test_locked_and_unauthorized(self):
        self.assertIn("test:live:setup", self.invoke("locked", 2, []))
        self.assertIn("HTTP 401", self.invoke("denied", 1, ["grade"]))

    def test_semantic_failures(self):
        self.assertIn("批改 失败", self.invoke("wrong", 1, ["grade", "cards"]))
        self.assertIn("制卡 失败", self.invoke("bad-quote", 1, ["grade", "cards"]))
