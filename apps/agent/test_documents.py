from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from backend.backup import capture, replace
from backend.documents import Documents, split_into
from backend.drafts import Drafts
from backend.errors import Failure
from backend.library import Library
from backend.store import Store, transaction


def draft(front, quote):
    return {"category": "Cards", "front": front, "back": "A", "quote": quote}


def choose(item):
    return {key: item[key] for key in ("id", "category", "front", "back")}


class DocumentsTest(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        store = Store(self.root)
        self.db = store.db
        self.addCleanup(self.db.close)
        self.docs = Documents(store)
        self.drafts = Drafts(self.db)
        self.key = self.docs.add({"title": "材料", "text": "a" * 3800 + "\r\n\r\n第二段"})["id"]
        self.ref = {"documentId": self.key}

    def test_sections_limits(self):
        sections = []
        split_into(sections, " \n ")
        split_into(sections, "a" * 3799 + "📚" + "b" * 3798, 4)
        self.assertEqual(sections, [{"location": "第 4 页", "text": "a" * 3799},
                                    {"location": "第 4 页", "text": "📚" + "b" * 3798}])
        with self.assertRaises(Failure):
            split_into(sections * 1000, "overflow")
        with self.assertRaises(Failure):
            self.docs.add({"title": "empty", "text": "   \n"})

    def test_resume_after_empty_and_keep_invalid_out(self):
        self.drafts.save(self.key, 0, [])
        old = capture(self.db)
        with transaction(self.db):
            replace(self.db, old)
        index, section = self.drafts.resume(self.key)
        self.assertEqual((index, section["text"]), (1, "第二段"))
        card = draft("问题", "第二")
        for cards in ([card, draft("bad", "不存在")], [card] * 21, [{**card, "accepted_id": "bad"}]):
            with self.assertRaises(Failure):
                self.drafts.save(self.key, index, cards)
            self.assertEqual(capture(self.db), old)
        self.drafts.save(self.key, index, [card, card])
        self.assertIsNone(self.drafts.resume(self.key))
        self.assertEqual(self.drafts.list(self.ref)["total"], 1)
        with self.assertRaises(Failure):
            self.drafts.save(self.key, 1, [])

    def test_corrupt_progress_and_quote_cannot_replace_old_source(self):
        self.drafts.save(self.key, 0, [draft("问题", "a")])
        before = capture(self.db)
        for table, field, value in [("completed_sections", "section", 1),
                                    ("drafts", "quote", "other"), ("documents", "sections", "[]")]:
            broken = capture(self.db)
            broken[table][0][field] = value
            with self.assertRaises(Failure), transaction(self.db):
                replace(self.db, broken)
            self.assertEqual(capture(self.db), before)

    def test_review_selection_is_atomic_and_repeat_safe(self):
        self.drafts.save(self.key, 0, [draft("One", "a"), draft("Two", "aa"), draft("Three", "aaa")])
        other = self.docs.add({"title": "else", "text": "xyz"})["id"]
        self.drafts.save(other, 0, [draft("Wrong", "x")])
        foreign = self.drafts.list({"documentId": other})["cards"][0]
        first, second, third = map(choose, self.drafts.list(self.ref)["cards"])
        first["front"] = "three"
        second["category"] = "cards"
        with self.assertRaises(Failure):
            self.drafts.accept({**self.ref, "cards": [first, choose(foreign)]})
        library = Library(self.db)
        self.assertEqual(library.list({})["decks"], [])
        self.assertEqual(self.drafts.list(self.ref)["total"], 3)
        selection = {**self.ref, "cards": [first, second]}
        self.assertEqual(self.drafts.accept(selection)["added"], 2)
        summary = library.list({})
        self.assertEqual(len(summary["decks"]), 1)
        self.assertEqual([row["front"] for row in summary["cards"]], ["three", "Two"])
        card = summary["cards"][0]["id"]
        self.assertEqual(self.drafts.citation({"cardId": card}),
                         {"title": "材料", "location": "第 1 段起", "quote": "a"})
        remaining, = self.drafts.list(self.ref)["cards"]
        self.assertEqual(remaining["id"], third["id"])
        self.assertEqual(remaining["duplicate"], 1)
        library.delete_card({"id": card, "revision": 1})
        self.assertEqual(self.drafts.accept(selection)["added"], 0)
        self.assertEqual(library.list({})["total"], 1)
