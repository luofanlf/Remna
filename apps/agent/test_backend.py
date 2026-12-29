import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from backend.server import MAX_FRAME

ENTRY = Path(__file__).resolve().with_name("agent.py")


class BackendTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="Remna v2 ")
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        binary = os.environ.get("REMNA_TEST_BACKEND")
        self.command = ([binary] if binary else [sys.executable, "-I", "-B", "-S", str(ENTRY)])
        self.command += ["--backend-v2", "--data-dir", folder.name]
        self.child = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, cwd="/")
        self.addCleanup(self.finish)

    def finish(self):
        self.child.stdin.close()
        try:
            self.child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
            raise
        finally:
            self.child.stdout.close()
            self.child.stderr.close()

    def request(self, method, **params):
        data = {"jsonrpc": "2.0", "id": "request", "method": method, "params": params}
        self.child.stdin.write(json.dumps(data).encode() + b"\n")
        self.child.stdin.flush()
        reply = json.loads(self.child.stdout.readline())
        self.assertEqual(reply["id"], "request")
        return reply

    def test_lifecycle(self):
        self.assertIn("error", self.request("health"))
        self.assertIn("error", self.request("initialize", version=1))
        init = self.request("initialize", version=2)["result"]
        self.assertEqual(init["maxFrame"], MAX_FRAME)
        self.assertEqual(init["version"], 2)
        instance = init["instanceId"]
        self.assertIn("error", self.request("initialize", version=2))
        self.assertIn("error", self.request("shutdown", instanceId="old"))
        self.assertIn("error", self.request("tool.call", instanceId=instance))
        second = subprocess.run(self.command, input=b"", capture_output=True, timeout=5)
        self.assertNotEqual(second.returncode, 0)
        self.assertEqual(self.request("health", instanceId=instance)["result"],
                         {"status": "ready", "instanceId": instance})
        self.assertIsNone(self.request("shutdown", instanceId=instance)["result"])
        self.assertEqual(self.child.wait(timeout=5), 0)
        self.assertFalse((self.directory / "remna.sqlite").exists())

    def test_invalid_and_oversize_frames(self):
        output, diagnostic = self.child.communicate(
            b"secret\xff\n" + b'{"id":"1","id":"2"}\n' + b"x" * (MAX_FRAME + 1) + b"\n",
            timeout=5)
        self.assertNotIn(b"secret", output + diagnostic)
        self.assertEqual([json.loads(line)["error"]["code"] for line in output.splitlines()],
                         [-32700, -32700])
