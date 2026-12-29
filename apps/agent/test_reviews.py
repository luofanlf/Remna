from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import unittest

from backend.backup import replace
from backend.errors import Failure
from backend.library import Library
from backend.reviews import Reviews
from backend.scheduler import MODEL, candidates, parse_state
from backend.store import Store, transaction
from test_storage import FIXTURES


class ScheduleTest(unittest.TestCase):
    def test_frozen(self):
        fixture = json.loads((FIXTURES / "fsrs.json").read_text())
        self.assertEqual(MODEL, fixture["model"])
        previous = None
        for turn in fixture["turns"]:
            actual = candidates(previous, turn["now"])
            self.assertEqual(actual, turn["options"])
            selected = actual[turn["selected"] - 1]
            previous = parse_state(json.dumps(selected["state"]), selected["dueAt"])

    def test_frozen_sequences(self):
        # Captured from the desktop scheduler before its removal. Each digest covers
        # 16 consecutive rounds including every candidate state, clock and selection.
        hashes = json.loads((FIXTURES / "fsrs-sequences.json").read_text())
        self.assertEqual(len(hashes), 64)
        for seed, digest in enumerate(hashes, 1):
            now, previous, index = 1797379170000 + seed, None, seed
            trace = []
            for turn in range(16):
                options = candidates(previous, now)
                index = (index * 16807) % 2147483647
                selected = options[index % 4]
                trace.append(dict(now=now, all=options, pick=index % 4, turn=turn))
                now = selected["dueAt"] + (0, 120000, 86400000, 864000000)[turn % 4]
                previous = parse_state(json.dumps(selected["state"]), selected["dueAt"])
            data = json.dumps(trace, sort_keys=True, separators=(",", ":")).encode()
            self.assertEqual(sha256(data).hexdigest(), digest, seed)

    def test_against_locked_desktop_engine(self):
        # The reference implementation is used only during migration checks.
        script = """
        import {createEmptyCard,fsrs,Grades} from 'ts-fsrs'
        const f=fsrs({enable_fuzz:false})
        for(let seed=1;seed<=64;seed++){
          let now=1797379170000+seed, card=createEmptyCard(now), index=seed
          for(let turn=0;turn<16;turn++){
            const options=f.repeat(card,now)
            const all=Grades.map(grade=>({grade,dueAt:+options[grade].card.due,state:options[grade].card}))
            index=(index*16807)%2147483647
            const pick=index%4
            console.log(JSON.stringify({now,all,pick,turn}))
            card=JSON.parse(JSON.stringify(all[pick].state))
            now=all[pick].dueAt+[0,120000,86400000,864000000][turn%4]
          }
        }
        """
        output = subprocess.check_output(["node", "--input-type=module", "-e", script],
                                         cwd=FIXTURES.parents[2] / "apps/desktop", text=True)
        previous = None
        for line in output.splitlines():
            item = json.loads(line)
            actual = candidates(previous if item["turn"] else None, item["now"])
            self.assertEqual(actual, item["all"])
            selected = actual[item["pick"]]
            previous = parse_state(json.dumps(selected["state"]), selected["dueAt"])


class ReviewsTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.db = Store(self.root).db
        self.addCleanup(self.db.close)
        self.at = 1797350370000
        self.service = Reviews(self.db, lambda: self.at)
        self.library = Library(self.db, lambda: self.at)
        deck = self.library.create_deck({"name": "d"})
        self.card = self.library.create_card({"deckId": deck["id"], "front": "q", "back": "a"})

    def assert_unchanged(self):
        for table in ("memory_states", "review_logs"):
            self.assertEqual(self.db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)

    def test_practice_and_expiry(self):
        practice = {**self.card, "attempt": "test", "grade": 2}
        self.service.practice(practice)
        self.assertTrue(self.service.practice(practice)["replayed"])
        with self.assertRaises(Failure):
            self.service.practice({**practice, "grade": 1})
        for delta, grade in ((-1, 2), (60000, 1), (300001, 4)):
            preview = self.service.preview(self.card)
            self.at += delta
            with self.assertRaises(Failure):
                self.service.confirm({"attempt": preview["attempt"], "grade": grade})
        preview = self.service.preview(self.card)
        self.db.execute("UPDATE cards SET revision=2")
        with self.assertRaises(Failure):
            self.service.confirm({"attempt": preview["attempt"], "grade": 2})
        self.assert_unchanged()

    def test_failed_commit_duplicate_and_restart(self):
        first, other = [self.service.preview(self.card)["attempt"] for _ in range(2)]
        action = {"attempt": first, "grade": 3}
        self.db.execute("""CREATE TRIGGER deny BEFORE INSERT ON review_logs
            BEGIN SELECT raise(ABORT,'write failure'); END""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.service.confirm(action)
        self.assert_unchanged()
        self.db.execute("DROP TRIGGER deny")
        self.service.confirm(action)
        with self.assertRaises(Failure):
            self.service.confirm({"attempt": other, "grade": 2})
        self.db.close()
        reopened = Store(self.root).db
        self.addCleanup(reopened.close)
        service = Reviews(reopened)
        self.assertTrue(service.confirm(action)["replayed"])
        with self.assertRaises(Failure):
            service.confirm({**action, "grade": 4})
        self.assertEqual(reopened.execute("SELECT count(*) FROM review_logs").fetchone()[0], 1)
        self.assertEqual(reopened.execute("SELECT revision FROM memory_states").fetchone()[0], 1)

    def test_resume_m7(self):
        data = json.loads((FIXTURES / "remna-1.json").read_text())
        with transaction(self.db):
            replace(self.db, data)
        state = data["memory_states"][0]
        self.at = state["due_at"]
        preview = self.service.preview({"id": state["card_id"], "revision": 2})
        self.service.confirm({"attempt": preview["attempt"], "grade": 3})
        after = self.db.execute("SELECT * FROM memory_states").fetchone()
        self.assertEqual(after["revision"], 2)
        self.assertEqual(after["due_at"], preview["choices"][2]["dueAt"])
        self.assertEqual(self.db.execute("SELECT before_state FROM review_logs WHERE attempt_id=?",
                                         (preview["attempt"],)).fetchone()[0], state["state"])
