import json
import os
from pathlib import Path
import sqlite3
import subprocess
import time
from contextlib import closing
import sys
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from backend.server import MAX_FRAME

ENTRY = Path(__file__).resolve().with_name("agent.py")


class BackendTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Measure first launch separately. macOS may verify a freshly built bundle.
        binary = os.environ.get("REMNA_TEST_BACKEND")
        if binary:
            with TemporaryDirectory() as directory:
                subprocess.run([binary, "--backend-v2", "--data-dir", directory],
                               input=b"", check=True, timeout=20)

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

    def connect(self):
        self.instance = self.request("initialize", version=2)["result"]["instanceId"]

    def call(self, method, **params):
        reply = self.request(method, instanceId=self.instance, **params)
        self.assertIn("result", reply)
        return reply["result"]

    def reject(self, method, **params):
        self.assertIn("error", self.request(method, instanceId=self.instance, **params))

    def test_library(self):
        self.connect()
        self.assertEqual(self.call("library.list")["total"], 0)
        a = self.call("deck.create", name=" Demo ")["id"]
        self.reject("deck.create", name="demo")
        b = self.call("deck.create", name="two")["id"]
        self.call("deck.rename", id=b, name="新分类")
        card = self.call("card.create", deckId=a, front="问题", back="答案")
        self.reject("card.create", deckId=a, front="📚" * 2001, back="答案")
        self.reject("deck.delete", id=a)
        self.reject("deck.delete", id=a, moveTo="unknown")
        self.assertEqual(self.call("card.answer", **card), "答案")
        self.call("deck.delete", id=a, moveTo=b)
        self.reject("card.answer", **card)
        self.reject("card.edit", **card, deckId=b, front="x", back="y")
        row, = self.call("library.list", deckId=b)["cards"]
        self.assertNotIn("back", row)
        self.assertEqual(row["revision"], 2)
        new = self.call("card.edit", id=row["id"], revision=2, deckId=b, front="x", back="y")
        self.assertEqual(self.call("card.answer", **new), "y")
        self.assertEqual(self.call("review.queue")["due"], 1)
        self.reject("review.queue", now=1)
        self.reject("card.delete", **card)
        self.call("card.delete", **new)
        self.call("deck.delete", id=b)
        self.assertEqual(self.call("practice.queue")["cards"], [])

    def test_review_and_restore(self):
        self.connect()
        deck = self.call("deck.create", name="d")
        card = self.call("card.create", deckId=deck["id"], front="q", back="a")
        self.call("backup.export")
        old = self.call("review.preview", **card)
        self.call("backup.restore", confirm=True)
        self.reject("review.confirm", attempt=old["attempt"], grade=2)
        preview = self.call("review.preview", **card)
        self.call("practice.record", **card, attempt="p", grade=1)
        self.assertIsNone(self.call("library.list")["cards"][0]["dueAt"])
        action = {"attempt": preview["attempt"], "grade": 2}
        self.reject("review.confirm", **action, dueAt=1)
        self.reject("review.confirm", **action, result={"response": "x"})
        self.call("review.confirm", **action)
        self.assertTrue(self.call("review.confirm", **action)["replayed"])
        self.assertEqual(self.call("library.list")["cards"][0]["dueAt"], preview["choices"][1]["dueAt"])

    def test_confirmed_write_survives_lost_reply(self):
        self.connect()
        deck = self.call("deck.create", name="test")
        card = self.call("card.create", deckId=deck["id"], front="q", back="a")
        attempt = self.call("review.preview", **card)["attempt"]
        params = dict(attempt=attempt, grade=3)
        self.assertFalse(self.call("study.receipt", kind="review", **params)["committed"])
        request = dict(jsonrpc="2.0", id="lost", method="review.confirm",
                       params=dict(instanceId=self.instance, **params))
        self.child.stdin.write(json.dumps(request).encode() + b"\n")
        self.child.stdin.flush()
        # Observe the durable commit from a separate reader without consuming the acknowledgement.
        file = self.directory / "remna.sqlite"
        with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)) as reader:
            deadline = time.monotonic() + 3
            while not reader.execute("SELECT count(*) FROM review_logs").fetchone()[0]:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.01)
        self.child.kill()
        self.finish()
        self.child = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, cwd="/")
        self.connect()
        self.assertTrue(self.call("study.receipt", kind="review", **params)["committed"])
        self.reject("study.receipt", kind="review", attempt=attempt, grade=4)
        self.assertEqual(self.call("storage.snapshot")["counts"]["review_logs"], 1)
        practice = dict(**card, attempt=str(uuid4()), grade=1)
        self.call("practice.record", **practice)
        self.assertTrue(self.call("study.receipt", kind="practice", **practice)["committed"])
        self.assertEqual(self.call("library.list")["decks"][0]["due"], 0)

    def test_selected_draft_receipt(self):
        from backend.backup import write
        from test_storage import FIXTURES
        self.connect()
        root = self.directory / ".remna-transfer"
        data = json.loads((FIXTURES / "remna-1.json").read_text())
        write(root / "library.remna", data)
        self.call("backup.restore", confirm=True)
        doc = data["documents"][0]["id"]
        drafts = self.call("draft.list", documentId=doc)["cards"]
        cards = [{k: row[k] for k in ("id", "category", "front", "back")} for row in drafts]
        params = dict(documentId=doc, ids=[card["id"] for card in cards])
        self.assertFalse(self.call("draft.receipt", **params)["committed"])
        token = str(uuid4())
        file = root / (token + ".upload")
        file.write_text(json.dumps(dict(documentId=doc, cards=cards)))
        self.assertEqual(self.call("draft.accept", token=token)["added"], len(cards))
        self.assertTrue(self.call("draft.receipt", **params)["committed"])
        self.assertFalse(file.exists())

    def test_document_upload(self):
        self.connect()
        token = str(uuid4())
        upload = self.directory / ".remna-transfer" / (token + ".upload")
        upload.write_bytes("中文\r\n\r\nnotes".encode())
        params = {"title": "资料", "format": "md", "token": token}
        doc = self.call("document.import", **params)
        self.assertFalse(upload.exists())
        self.reject("document.import", **params)
        self.reject("document.import", title="bad", format="md", token="../file")
        self.reject("document.import", path="/example")
        self.reject("draft.save", documentId=doc["id"])
        self.assertEqual(self.call("draft.list", documentId=doc["id"])["completed"], 0)
        self.assertEqual(self.call("document.get", id=doc["id"])["sections"][0]["text"], "中文\n\nnotes")
        upload.write_bytes(b"private-pdf-data")
        self.reject("document.import", title="bad", token=token, format="pdf")
        self.assertFalse(upload.exists())
        with upload.open("wb") as out:
            out.truncate(50000001)
        self.reject("document.import", **params)
        original = self.directory / "unrelated"
        original.write_text("private")
        upload.symlink_to(original)
        self.reject("document.import", **params)
        self.assertEqual(original.read_text(), "private")
        self.assertEqual(len(self.call("document.list")), 1)
        self.call("shutdown")
        self.assertEqual(self.child.wait(timeout=5), 0)
        self.assertNotIn(b"private-pdf-data", self.child.stderr.read())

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
        self.assertTrue((self.directory / "remna.sqlite").exists())

    def test_refuse_legacy_entry_and_broken_profile(self):
        result = subprocess.run(self.command[:-3], input=b"", capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 2)
        file = self.directory / "remna.sqlite"
        file.write_bytes(b"broken")
        self.assertIn("error", self.request("initialize", version=2))
        self.assertIn("error", self.request("library.list"))
        self.assertEqual(file.read_bytes(), b"broken")
        self.assertFalse((self.directory / "backend-v2.ready").exists())

    def test_invalid_and_oversize_frames(self):
        output, diagnostic = self.child.communicate(
            b"secret\xff\n" + b'{"id":"1","id":"2"}\n' + b"x" * (MAX_FRAME + 1) + b"\n",
            timeout=5)
        self.assertNotIn(b"secret", output + diagnostic)
        self.assertEqual([json.loads(line)["error"]["code"] for line in output.splitlines()],
                         [-32700, -32700])
