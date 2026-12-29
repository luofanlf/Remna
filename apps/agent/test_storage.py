from contextlib import closing
import gzip
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from backend import backup
from backend.errors import Failure
from backend.store import Store, migrate

FIXTURES = Path(__file__).resolve().parents[2] / "tests/fixtures/m7"


class StorageTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="v2 #")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_every_version_and_second_open(self):
        for version in range(7):
            with self.subTest(version=version):
                root = self.root / str(version)
                root.mkdir()
                if version:
                    with closing(sqlite3.connect(root / "remna.sqlite")) as db:
                        if version == 3:
                            db.executescript((FIXTURES / "legacy-v3.sql").read_text())
                        else:
                            migrate(db, 0, version)
                            db.execute("INSERT INTO decks VALUES ('d','旧分类',1)")
                        db.commit()
                for _ in range(2):
                    with closing(Store(root).db) as db:
                        self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 6)
                        if version:
                            self.assertEqual(db.execute("SELECT name FROM decks").fetchone()[0], "旧分类")
                        if version == 3:
                            self.assertEqual(tuple(db.execute("SELECT * FROM practice_logs").fetchone()),
                                             ("p", "c", 3, 1, None))
                if 0 < version < 6:
                    with closing(sqlite3.connect(root / f"before-v{version}.sqlite")) as old:
                        self.assertEqual(old.execute("PRAGMA user_version").fetchone()[0], version)

    def test_snapshot_includes_live_wal(self):
        store = Store(self.root)
        with closing(store.db) as db:
            db.execute("INSERT INTO decks VALUES ('d','new',100)")
            self.assertGreater((self.root / "remna.sqlite-wal").stat().st_size, 0)
            self.assertEqual(store.snapshot({})["counts"]["decks"], 1)
            with closing(sqlite3.connect(self.root / "snapshot.sqlite")) as copy:
                self.assertEqual(copy.execute("SELECT name FROM decks").fetchone()[0], "new")

    def test_refuse_future_or_missing_schema_and_symlinks(self):
        path = self.root / "remna.sqlite"
        for version in (7, 6):
            with closing(sqlite3.connect(path)) as db:
                db.execute(f"PRAGMA user_version={version}")
            with self.assertRaises(Failure):
                Store(self.root)
        path.rename(self.root / "original")
        path.symlink_to(self.root / "original")
        with self.assertRaises(Failure):
            Store(self.root)

    def test_rollback_and_recovery(self):
        store = Store(self.root)
        self.addCleanup(store.db.close)
        service = backup.Backup(store)
        store.db.execute("INSERT INTO decks VALUES ('d','keep',100)")
        old = backup.capture(store.db)
        fixture = json.loads((FIXTURES / "remna-1.json").read_text())
        confirm = {"confirm": True}
        for raw in (b"not gzip", gzip.compress(b"Remna/1\nfake\n{}")):
            service.file.write_bytes(raw)
            with self.assertRaises((OSError, Failure)):
                service.restore(confirm)
        for invalid in ({"decks": []}, {"cards": [{}]}, {"drafts": None}):
            backup.write(service.file, {**fixture, **invalid})
            with self.assertRaises((Failure, sqlite3.IntegrityError)):
                service.restore(confirm)
            self.assertEqual(backup.capture(store.db), old)
        backup.write(service.file, fixture)
        with self.assertRaises(Failure):
            service.restore({"confirm": 1})
        with patch("os.fsync", side_effect=OSError(28, "disk full")), self.assertRaises(OSError):
            service.restore(confirm)
        self.assertEqual(backup.capture(store.db), old)
        self.assertEqual(service.restore(confirm), 2)
        self.assertEqual(backup.read(service.recovery), old)
        service.export({})
        self.assertEqual(backup.read(service.file), fixture)
