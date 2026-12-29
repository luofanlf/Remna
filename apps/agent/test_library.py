from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from backend.library import Library
from backend.store import Store


class LibraryTest(unittest.TestCase):
    def test_stable_order_wake_and_read_only(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        db = Store(Path(folder.name)).db
        self.addCleanup(db.close)
        at = 1000
        service = Library(db, lambda: at)
        db.execute("INSERT INTO decks VALUES ('d','name',1)")
        for card in "gfedcba":
            db.execute("INSERT INTO cards VALUES (?,'d','q','a',1,1)", (card,))
        for card, due in [("a", 1001), ("b", 1000), ("c", 900), ("d", 900)]:
            db.execute("INSERT INTO memory_states VALUES (?,'{}',?,1,'test')", (card, due))
        db.execute("INSERT INTO practice_logs VALUES ('p','g',900,1,NULL)")
        changes = db.total_changes

        def ids(reply):
            return "".join(row["id"] for row in reply["cards"])

        review = service.review({})
        self.assertEqual((review["due"], review["total"], review["nextRefreshAt"]), (6, 7, 1001))
        self.assertEqual(ids(review), "cdbefg")
        self.assertEqual(ids(service.review({"limit": 2, "offset": 1})), "db")
        self.assertEqual(ids(service.practice({})), "fedcb")
        at += 1
        self.assertEqual(ids(service.review({})), "cdbaefg")
        self.assertIsNone(service.list({})["nextRefreshAt"])
        self.assertEqual(service.answer({"id": "a", "revision": 1}), "a")
        self.assertEqual(db.total_changes, changes)
