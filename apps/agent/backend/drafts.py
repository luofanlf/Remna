"""Segment completion is private to the generation service. Only reviewed selections create cards."""
from collections import Counter, defaultdict

from learning_agent.compaction import digest
from learning_agent.interview import normalize
from .documents import document_id, source
from .errors import check, require
from .inputs import fields, identifier, integer, new_id, now_ms, page, text
from .library import insert_card
from .store import transaction


def content(item):
    return text(item["front"], 4000), text(item["back"], 20000), text(item["category"], 60)


class DocumentMatches:
    """Compare one batch of effective fronts with each other and the saved library."""
    def __init__(self):
        self.candidates = {}
        self.counts = defaultdict(Counter)

    def add(self, key, front, category):
        check(key not in self.candidates)
        label = normalize(front)
        self.candidates[key] = (label, category)
        self.counts[label][category] += 1

    def scan(self, db):
        """Yield between chunks so asynchronous checks can be cancelled."""
        if not self.candidates:
            return
        rows = db.execute("SELECT c.front,d.name FROM cards c JOIN decks d ON c.deck_id=d.id")
        for n, (front, category) in enumerate(rows):
            if n % 256 == 0:
                yield
            label = normalize(front)
            if label in self.counts:
                self.counts[label][category] += 1

    def matches(self, key):
        label, own = self.candidates[key]
        return sorted(name for name, count in self.counts[label].items() if count > int(name == own))


class Drafts:
    def __init__(self, db):
        self.db = db

    def completed(self, key):
        rows = self.db.execute("SELECT section FROM completed_sections WHERE document_id=? ORDER BY section",
                               (key,))
        indexes = [row[0] for row in rows]
        check(indexes == list(range(len(indexes))))
        return len(indexes)

    def resume(self, key):
        doc = source(self.db, key)
        index = self.completed(key)
        check(index <= len(doc["sections"]))
        if index < len(doc["sections"]):
            return index, doc["sections"][index]
        return None

    def save(self, key, index, cards, preferred="", *, check_write=None, versions=None):
        integer(index)
        require(isinstance(cards, list) and len(cards) <= 20)
        added = {}
        with transaction(self.db):
            if check_write:
                check_write()
            current = self.resume(key)
            check(current and current[0] == index)
            for item in cards:
                fields(item, "front back category quote")
                quote = text(item["quote"], 500)
                require(quote in current[1]["text"])
                front, back, category = content(item)
                draft = new_id()
                inserted = self.db.execute("""INSERT INTO drafts(id,document_id,section,front,back,category,quote)
                    VALUES (?,?,?,?,?,?,?) ON CONFLICT(document_id,front) DO NOTHING""",
                    (draft, key, index, front, back, preferred or category, quote))
                if inserted.rowcount:
                    added[draft] = digest([front, back, preferred or category])
            self.db.execute("INSERT INTO completed_sections VALUES (?,?)", (key, index))
        if versions is not None:
            versions.update(added)
        return index + 1

    def list(self, p):
        fields(p, "documentId", "limit offset")
        key = document_id(p["documentId"])
        check(self.db.execute("SELECT 1 FROM documents WHERE id=?", (key,)).fetchone())
        total = self.db.execute("SELECT count(*) FROM drafts WHERE document_id=? AND accepted_id IS NULL",
                                (key,)).fetchone()[0]
        rows = self.db.execute("""SELECT id,section,front,back,category,quote
            FROM drafts WHERE document_id=? AND accepted_id IS NULL ORDER BY category,section,rowid
            LIMIT ? OFFSET ?""", (key, *page(p, 20)))
        cards = [dict(row) for row in rows]
        if cards:
            # Keep only hits for this page, even in large libraries.
            wanted = {normalize(card["front"]) for card in cards}
            saved = set()
            for row in self.db.execute("SELECT front FROM cards"):
                label = normalize(row[0])
                if label in wanted:
                    saved.add(label)
                    if saved == wanted:
                        break
            for card in cards:
                card["duplicate"] = int(normalize(card["front"]) in saved)
        return {"completed": self.completed(key), "total": total, "cards": cards}

    def receipt(self, p):
        fields(p, "documentId ids")
        key = document_id(p["documentId"])
        require(isinstance(p["ids"], list) and 0 < len(p["ids"]) <= 40000)
        ids = {identifier(item) for item in p["ids"]}
        require(len(ids) == len(p["ids"]))
        accepted = self.db.execute("SELECT id FROM drafts WHERE document_id=? AND accepted_id IS NOT NULL",
                                   (key,))
        return {"committed": ids.issubset(row[0] for row in accepted)}

    def accept(self, p):
        fields(p, "documentId cards")
        key = document_id(p["documentId"])
        require(isinstance(p["cards"], list) and 0 < len(p["cards"]) <= 40000)
        seen, pending = set(), []
        duplicates = DocumentMatches()
        with transaction(self.db):
            for item in p["cards"]:
                fields(item, "id front back category", "allowDuplicate")
                require(type(item.get("allowDuplicate", False)) is bool)
                draft = identifier(item["id"])
                require(draft not in seen)
                seen.add(draft)
                front, back, name = content(item)
                row = self.db.execute("SELECT accepted_id FROM drafts WHERE document_id=? AND id=?",
                                      (key, draft)).fetchone()
                check(row)
                if row[0] is not None:
                    continue
                pending.append((draft, front, back, name, item.get("allowDuplicate", False)))
                duplicates.add(draft, front, name)
            # Recheck edited, selected drafts inside the same write transaction.
            for _ in duplicates.scan(self.db):
                pass  # Synchronous inside the write transaction.
            for draft, front, back, name, allow in pending:
                check(allow or not duplicates.matches(draft))
                deck = self.db.execute("SELECT id FROM decks WHERE name=?", (name,)).fetchone()
                deck_id = deck[0] if deck else new_id()
                at = now_ms()
                if not deck:
                    self.db.execute("INSERT INTO decks VALUES (?,?,?)", (deck_id, name, at))
                card = insert_card(self.db, deck_id, front, back, at)
                self.db.execute("UPDATE drafts SET accepted_id=? WHERE id=?", (card["id"], draft))
        return {"added": len(pending)}

    def citation(self, p):
        fields(p, "cardId")
        row = self.db.execute("""SELECT document_id,quote,section FROM drafts WHERE accepted_id=?""",
                              (identifier(p["cardId"]),)).fetchone()
        if row:
            doc = source(self.db, row["document_id"])
            return {"title": doc["title"], "quote": row["quote"],
                    "location": doc["sections"][row["section"]]["location"]}
