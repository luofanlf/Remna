"""Only a freshly created development preview gets sample cards."""
import json
import subprocess
import sys
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend.library import Library
from backend.preview import seed
from backend.store import Store

ENTRY = Path(__file__).resolve().with_name("agent.py")


class PreviewLibraryTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "Remna Preview"
        self.root.mkdir()

    def launch(self, root, *, preview=True, frozen=False):
        command = [sys.executable, "-I", "-B", "-S"]
        if frozen:
            command += ["-c", "import sys, runpy; sys.frozen = True; "
                        "sys.argv.pop(0); runpy.run_path(sys.argv[0], run_name='__main__')"]
        command.append(str(ENTRY))
        if preview:
            command.append("--preview")
        command += ["--backend-v2", "--data-dir", str(root)]
        frame = dict(jsonrpc="2.0", id="start", method="initialize", params={"version": 2})
        result = subprocess.run(command, input=json.dumps(frame) + "\n", text=True,
                                capture_output=True, timeout=5)
        if result.returncode == 0:
            self.assertIn("result", json.loads(result.stdout))
        return result.returncode

    def test_seed_once_even_when_cards_are_deleted(self):
        self.assertEqual(self.launch(self.root), 0)
        with closing(Store(self.root).db) as db:
            library = Library(db)
            self.assertEqual([deck["total"] for deck in library.list({})["decks"]], [3, 3])
            queue = library.review({})
            self.assertEqual(queue["due"], 6)
            for card in queue["cards"]:
                ref = {"id": card["id"], "revision": card["revision"]}
                self.assertTrue(library.answer(ref))
                library.delete_card(ref)
        self.assertEqual(self.launch(self.root), 0)
        with closing(Store(self.root).db) as db:
            self.assertEqual(Library(db).list({})["total"], 0)

    def test_requires_development_flag_and_separate_profile(self):
        other = self.root.parent / "Remna"
        other.mkdir()
        self.assertEqual(self.launch(other), 2)
        alias = other.parent / "alias" / self.root.name
        alias.parent.mkdir()
        alias.symlink_to(other)
        self.assertNotEqual(self.launch(alias), 0)
        self.assertFalse(list(other.iterdir()))
        self.assertEqual(self.launch(self.root, frozen=True), 2)
        self.assertFalse(list(self.root.iterdir()))
        self.assertEqual(self.launch(self.root, preview=False), 0)
        with closing(Store(self.root).db) as db:
            self.assertEqual(Library(db).list({})["decks"], [])
            Library(db).create_deck({"name": "保留"})
        self.assertEqual(self.launch(self.root), 0)
        with closing(Store(self.root).db) as db:
            self.assertEqual([deck["name"] for deck in Library(db).list({})["decks"]], ["保留"])

    def test_partial_seed_is_not_published(self):
        with patch.object(Library, "create_card", side_effect=ValueError), self.assertRaises(ValueError):
            Store(self.root, seed=seed)
        self.assertFalse((self.root / "remna.sqlite").exists())
        self.assertFalse((self.root / "backend-v2.ready").exists())
        with closing(Store(self.root, seed=seed).db) as db:
            self.assertEqual(Library(db).review({})["due"], 6)
