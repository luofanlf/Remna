import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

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
        self.addCleanup(self.app.clear_workspace)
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
        one = self.app.workspace
        self.assertEqual(selected, {"id": one.id, "name": "甲"})
        self.assertEqual(one.cwd, self.first)
        self.assertEqual(Path.cwd(), start)
        with one.open_root() as fd:
            self.assertTrue(os.path.samestat(os.fstat(fd), self.first.stat()))
        other = await self.call("select", directory=str(self.second))
        with self.assertRaises(PermissionError), one.open_root():
            self.fail("previous selection was not revoked")
        await self.call("release", id=selected["id"])
        self.assertEqual(self.app.workspace.cwd, self.second)
        await self.call("release", id=other["id"])
        await self.call("release", id=other["id"])
        self.assertIsNone(self.app.workspace)

    async def test_invalid_root_and_replacement(self):
        link = self.root / "link"
        link.symlink_to(self.first)
        for candidate in ("relative", str(self.first / "notes.txt"), str(self.private), str(link), None):
            with self.assertRaises(Failure):
                await self.call("select", directory=candidate)
        await self.call("select", directory=str(self.first))
        self.first.rename(self.root / "old")
        self.first.mkdir()
        with self.assertRaises(PermissionError), self.app.workspace.open_root():
            self.fail("swapped directory accepted")
