"""Segment completion is private to the generation service. Only reviewed selections create cards."""
from .documents import document_id, source
from .errors import check, require
from .inputs import fields, identifier, integer, new_id, now_ms, page, text
from .library import insert_card
from .store import transaction


def content(item):
    return text(item["front"], 4000), text(item["back"], 20000), text(item["category"], 60)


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

    def save(self, key, index, cards, preferred="", *, check_write=None):
        integer(index)
        require(isinstance(cards, list) and len(cards) <= 20)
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
                self.db.execute("""INSERT INTO drafts(id,document_id,section,front,back,category,quote)
                    VALUES (?,?,?,?,?,?,?) ON CONFLICT(document_id,front) DO NOTHING""",
                    (new_id(), key, index, front, back, preferred or category, quote))
            self.db.execute("INSERT INTO completed_sections VALUES (?,?)", (key, index))
        return index + 1

    def list(self, p):
        fields(p, "documentId", "limit offset")
        key = document_id(p["documentId"])
        check(self.db.execute("SELECT 1 FROM documents WHERE id=?", (key,)).fetchone())
        total = self.db.execute("SELECT count(*) FROM drafts WHERE document_id=? AND accepted_id IS NULL",
                                (key,)).fetchone()[0]
        rows = self.db.execute("""SELECT id,section,front,back,category,quote,
            EXISTS(SELECT 1 FROM cards WHERE cards.front=drafts.front COLLATE NOCASE) AS duplicate
            FROM drafts WHERE document_id=? AND accepted_id IS NULL ORDER BY category,section,rowid
            LIMIT ? OFFSET ?""", (key, *page(p, 20)))
        return {"completed": self.completed(key), "total": total, "cards": [dict(row) for row in rows]}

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
        seen, added = set(), 0
        with transaction(self.db):
            for item in p["cards"]:
                fields(item, "id front back category")
                draft = identifier(item["id"])
                require(draft not in seen)
                seen.add(draft)
                front, back, name = content(item)
                row = self.db.execute("SELECT accepted_id FROM drafts WHERE document_id=? AND id=?",
                                      (key, draft)).fetchone()
                check(row)
                if row[0] is not None:
                    continue
                deck = self.db.execute("SELECT id FROM decks WHERE name=?", (name,)).fetchone()
                deck_id = deck[0] if deck else new_id()
                at = now_ms()
                if not deck:
                    self.db.execute("INSERT INTO decks VALUES (?,?,?)", (deck_id, name, at))
                card = insert_card(self.db, deck_id, front, back, at)
                self.db.execute("UPDATE drafts SET accepted_id=? WHERE id=?", (card["id"], draft))
                added += 1
        return {"added": added}

    def citation(self, p):
        fields(p, "cardId")
        row = self.db.execute("""SELECT document_id,quote,section FROM drafts WHERE accepted_id=?""",
                              (identifier(p["cardId"]),)).fetchone()
        if row:
            doc = source(self.db, row["document_id"])
            return {"title": doc["title"], "quote": row["quote"],
                    "location": doc["sections"][row["section"]]["location"]}
