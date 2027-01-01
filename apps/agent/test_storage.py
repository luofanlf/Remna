from contextlib import closing
import gzip
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from backend import backup
from backend.errors import Failure
from backend.store import Store, migrate
from backend.schema import MIGRATIONS

FIXTURES = Path(__file__).resolve().parents[2] / "tests/fixtures/m7"


class StorageTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="v2 #")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_every_version_and_second_open(self):
        for version in range(len(MIGRATIONS) + 1):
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
                        self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], len(MIGRATIONS))
                        if version:
                            self.assertEqual(db.execute("SELECT name FROM decks").fetchone()[0], "旧分类")
                        if version == 3:
                            self.assertEqual(tuple(db.execute("SELECT * FROM practice_logs").fetchone()),
                                             ("p", "c", 3, 1, None))
                if version:
                    self.assertEqual(len(list(root.glob("before-*.sqlite"))), 1)
                    with closing(sqlite3.connect(root / f"before-v{version}.sqlite")) as old:
                        self.assertEqual(old.execute("PRAGMA user_version").fetchone()[0], version)

    def test_ready_v6_upgrades_once_with_recovery_and_rollback(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            migrate(db, 0, 6)
            db.execute("INSERT INTO decks VALUES ('d','保留',1)")
            db.commit()
        (self.root / "backend-v2.ready").write_bytes(b"2\n")
        from backend.store import compare

        def fail_final(db, copy, version):
            if version == len(MIGRATIONS):
                raise Failure(-32004, "State conflict")
            return compare(db, copy, version)

        with patch("backend.store.compare", side_effect=fail_final), self.assertRaises(Failure):
            Store(self.root)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 6)
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name='learning_sessions'").fetchone())
        with closing(sqlite3.connect(self.root / "before-v6.sqlite")) as copy:
            self.assertEqual(copy.execute("SELECT name FROM decks").fetchone()[0], "保留")
        for _ in range(2):
            with closing(Store(self.root).db) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], len(MIGRATIONS))
                self.assertEqual(db.execute("SELECT name FROM decks").fetchone()[0], "保留")
                self.assertEqual(db.execute("SELECT count(*) FROM learning_sessions").fetchone()[0], 0)
        self.assertEqual(len(list(self.root.glob("before-v6*.sqlite"))), 2)

    def test_ready_v7_preserves_history_and_rolls_back_interview_schema(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            migrate(db, 0, 7)
            db.execute("INSERT INTO learning_sessions VALUES ('s','study','old',NULL,1,'paused')")
            db.execute("""INSERT INTO session_messages VALUES
                ('s',1,'id',1,'run','call',1,'user','{"message":{"content":"历史"},"sources":[]}')""")
            db.commit()
        (self.root / "backend-v2.ready").write_bytes(b"2\n")
        from backend.store import compare

        def fail(db, copy, version):
            if version == len(MIGRATIONS):
                raise Failure(-32004, "State conflict")
            return compare(db, copy, version)

        with patch("backend.store.compare", side_effect=fail), self.assertRaises(Failure):
            Store(self.root)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 7)
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='interviews'").fetchone())
        with closing(Store(self.root).db) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM interviews").fetchone()[0], 0)
            self.assertIn("历史", db.execute("SELECT payload FROM session_messages").fetchone()[0])
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_v8_migrates_existing_interview_and_rolls_back_the_entire_chain(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            migrate(db, 0, 8)
            db.execute("INSERT INTO learning_sessions VALUES ('ordinary','study','old',NULL,0,'paused')")
            for key, status in (("a", "paused"), ("b", "ended")):
                db.execute("INSERT INTO learning_sessions VALUES (?,'interview','old',NULL,5,?)", (key, status))
                db.execute("""INSERT INTO session_messages VALUES
                    (?,1,?,1,'run','call',1,'user','{"message":{"content":"主题"},"sources":[]}')""", (key, key))
                db.execute("INSERT INTO session_receipts VALUES (?,'op','signature',1,1)", (key,))
                db.execute("""INSERT INTO interviews VALUES (?,1,'project','d','{"phase":"reported"}')""", (key,))
            db.execute("INSERT INTO interview_reports VALUES ('r','a',1,1,'{}',3),('partial','a',2,0,'{}',3)")
            db.execute("INSERT INTO interview_batches VALUES ('batch','r','{}','')")
            db.execute("""INSERT INTO interview_drafts VALUES ('one','batch',1,'{}','d','accepted','card'),
                ('two','batch',2,'{}','d','pending',NULL)""")
            db.commit()
        (self.root / "backend-v2.ready").write_bytes(b"2\n")
        from backend.store import compare

        def fail(db, copy, version):
            if version > 8:
                raise Failure(-32004, "State conflict")
            return compare(db, copy, version)

        with patch("backend.store.compare", side_effect=fail), self.assertRaises(Failure):
            Store(self.root)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 8)
            self.assertEqual(db.execute("SELECT session_id FROM interview_reports WHERE id='r'").fetchone()[0], "a")
        for _ in range(2):
            with closing(Store(self.root).db) as db:
                self.assertEqual([tuple(r) for r in db.execute(
                    "SELECT id,session_id,number,topic_seq FROM interviews ORDER BY id")],
                    [("a", "a", 1, 1), ("b", "b", 1, 1)])
                self.assertEqual(db.execute("SELECT count(*) FROM session_receipts").fetchone()[0], 2)
                self.assertEqual(db.execute("SELECT sum(complete) FROM interview_reports").fetchone()[0], 1)
                self.assertEqual(db.execute("SELECT count(*) FROM interview_reports").fetchone()[0], 2)
                self.assertEqual(db.execute("""SELECT r.interview_id FROM interview_reports r
                    JOIN interview_batches b ON b.report_id=r.id JOIN interview_drafts d ON d.batch_id=b.id
                    WHERE card_id='card'""").fetchone()[0], "a")
                self.assertEqual(db.execute("SELECT status FROM interview_drafts WHERE id='two'").fetchone()[0], "pending")
                self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_v9_projects_group_by_directory_identity_and_never_grant_the_destination(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            migrate(db, 0, 9)
            for key, workspace in (("a", "one"), ("b", "two"), ("c", "one"), ("d", None)):
                db.execute("INSERT INTO learning_sessions VALUES (?,'interview','old',?,2,'paused')",
                           (key, workspace))
                for number in range(1, 3 if key == "a" else 2):
                    iid = key + str(number)
                    db.execute("""INSERT INTO session_messages VALUES
                        (?,?,?,1,'run','call',1,'user','{}')""", (key, number, iid))
                    db.execute("""INSERT INTO interviews VALUES (?,?,?,?,1,?,'target','{"phase":"reported"}')""",
                               (iid, key, number, number, "example" if workspace else "导入问答"))
            db.commit()
        (self.root / "backend-v2.ready").write_bytes(b"2\n")
        for _ in range(2):
            with closing(Store(self.root).db) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM interview_projects").fetchone()[0], 3)
                self.assertEqual([tuple(row) for row in db.execute(
                    "SELECT * FROM interview_session_projects ORDER BY session_id")],
                    [("a", "a", "example", None), ("b", "b", "example", None),
                     ("c", "a", "example", None), ("d", "d", None, None)])
                self.assertEqual(db.execute("SELECT count(*) FROM interviews").fetchone()[0], 5)
                self.assertFalse(db.execute("SELECT 1 FROM interview_projects WHERE source_deck_id IS NOT NULL").fetchone())
        self.assertTrue((self.root / "before-v9.sqlite").is_file())

    def test_handoff_all_tables_and_lost_database(self):
        path = self.root / "remna.sqlite"
        data = json.loads((FIXTURES / "remna-1.json").read_text())
        with closing(sqlite3.connect(path)) as db:
            db.row_factory = sqlite3.Row
            migrate(db, 0)
            backup.replace(db, data)
            db.commit()
        for _ in range(2):
            with closing(Store(self.root).db) as db:
                self.assertEqual(backup.capture(db), data)
        recovery, = self.root.glob("before-*.sqlite")
        self.assertEqual(recovery.stat().st_mode & 0o777, 0o600)
        with closing(sqlite3.connect(recovery)) as copy:
            copy.row_factory = sqlite3.Row
            self.assertEqual(backup.capture(copy), data)
        path.unlink()
        with self.assertRaises(Failure):
            Store(self.root)
        self.assertFalse(path.exists())

    def test_handoff_replays_uncheckpointed_wal(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            migrate(db, 0, 1)
        subprocess.run([sys.executable, "-I", "-B", "-S", "-c", """
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute('PRAGMA journal_mode=WAL')
db.execute("INSERT INTO decks VALUES ('d','wal',1)")
db.commit()
os._exit(0)
""", str(path)], check=True)
        self.assertGreater((self.root / "remna.sqlite-wal").stat().st_size, 0)
        with closing(Store(self.root).db) as db, closing(sqlite3.connect(self.root / "before-v1.sqlite")) as copy:
            for conn in (db, copy):
                self.assertEqual(conn.execute("SELECT name FROM decks").fetchone()[0], "wal")

    def test_handoff_busy_low_space_and_failed_comparison(self):
        path = self.root / "remna.sqlite"
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            migrate(db, 0, 1)
            db.execute("BEGIN")
            db.execute("SELECT * FROM cards").fetchall()
            with self.assertRaises(sqlite3.OperationalError):
                Store(self.root)
        with patch("shutil.disk_usage") as usage, self.assertRaises(Failure):
            usage.return_value.free = 0
            Store(self.root)
        self.assertFalse(list(self.root.glob("before-*.sqlite")))
        from backend.store import compare
        def fail_final_check(db, copy, version):
            if version == len(MIGRATIONS):
                raise Failure(-32004, "State conflict")
            return compare(db, copy, version)
        with patch("backend.store.compare", side_effect=fail_final_check), self.assertRaises(Failure):
            Store(self.root)
        self.assertFalse((self.root / "backend-v2.ready").exists())
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 1)
        prior = (self.root / "before-v1.sqlite").read_bytes()
        Store(self.root).db.close()
        self.assertEqual((self.root / "before-v1.sqlite").read_bytes(), prior)
        self.assertEqual(len(list(self.root.glob("before-*.sqlite"))), 2)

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
        for version in (len(MIGRATIONS) + 1, len(MIGRATIONS), 6):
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
        self.assertEqual(backup.read(next(self.root.glob("before-restore-*.remna"))), old)
        service.export({})
        self.assertEqual(backup.read(service.file), fixture)
