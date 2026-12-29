from .errors import check, require
from .inputs import fields, identifier, new_id, now_ms, page, reference, text
from .store import transaction

SUMMARY = """SELECT c.id, c.deck_id AS deckId, c.front, c.revision, m.due_at AS dueAt,
    max(coalesce((SELECT max(practiced_at) FROM practice_logs WHERE card_id=c.id),0),
        coalesce((SELECT max(reviewed_at) FROM review_logs WHERE card_id=c.id),0)) AS lastStudied
    FROM cards c LEFT JOIN memory_states m ON m.card_id=c.id"""


def insert_card(db, deck, front, back, at):
    card = new_id()
    db.execute("INSERT INTO cards(id,deck_id,front,back,created_at) VALUES(?,?,?,?,?)",
               (card, deck, front, back, at))
    return {"id": card, "revision": 1}


class Library:
    def __init__(self, db, clock=now_ms):
        self.db = db
        self.clock = clock

    def methods(self):
        return {"library.list": self.list, "deck.create": self.create_deck,
                "deck.rename": self.rename, "deck.delete": self.delete_deck,
                "card.create": self.create_card, "card.edit": self.edit,
                "card.delete": self.delete_card, "card.answer": self.answer,
                "review.queue": self.review, "practice.queue": self.practice}

    def create_deck(self, p):
        fields(p, "name")
        deck = new_id()
        with transaction(self.db):
            self.db.execute("INSERT INTO decks VALUES (?,?,?)", (deck, text(p["name"], 60), self.clock()))
        return {"id": deck}

    def rename(self, p):
        fields(p, "id name")
        with transaction(self.db):
            check(self.db.execute("UPDATE decks SET name=? WHERE id=?",
                                  (text(p["name"], 60), identifier(p["id"]))).rowcount)

    def delete_deck(self, p):
        fields(p, "id", "moveTo")
        deck = identifier(p["id"])
        with transaction(self.db):
            if "moveTo" in p:
                target = identifier(p["moveTo"])
                require(target != deck)
                check(self.db.execute("SELECT 1 FROM decks WHERE id=?", (target,)).fetchone())
                self.db.execute("UPDATE cards SET deck_id=?,revision=revision+1 WHERE deck_id=?",
                                (target, deck))
            else:
                check(not self.db.execute("SELECT 1 FROM cards WHERE deck_id=?", (deck,)).fetchone())
            check(self.db.execute("DELETE FROM decks WHERE id=?", (deck,)).rowcount)

    def create_card(self, p):
        fields(p, "deckId front back")
        with transaction(self.db):
            return insert_card(self.db, identifier(p["deckId"]), text(p["front"], 4000),
                               text(p["back"], 20000), self.clock())

    def edit(self, p):
        fields(p, "id revision deckId front back")
        card, revision = reference(p)
        with transaction(self.db):
            check(self.db.execute("""UPDATE cards SET deck_id=?,front=?,back=?,revision=revision+1
                  WHERE id=? AND revision=?""", (identifier(p["deckId"]), text(p["front"], 4000),
                                                 text(p["back"], 20000), card, revision)).rowcount)
        return {"id": card, "revision": revision + 1}

    def delete_card(self, p):
        fields(p, "id revision")
        with transaction(self.db):
            check(self.db.execute("DELETE FROM cards WHERE id=? AND revision=?", reference(p)).rowcount)

    def answer(self, p):
        fields(p, "id revision")
        row = self.db.execute("SELECT back FROM cards WHERE id=? AND revision=?", reference(p)).fetchone()
        check(row)
        return row[0]

    def list(self, p):
        fields(p, optional="deckId offset limit")
        return self._query(p, "list")

    def review(self, p):
        fields(p, optional="deckId offset limit")
        return self._query(p, "review")

    def practice(self, p):
        fields(p, optional="deckId")
        return self._query(p, "practice")

    def _query(self, p, kind):
        at = self.clock()
        deck = identifier(p["deckId"]) if "deckId" in p else None
        where, args = (" WHERE c.deck_id=?", (deck,)) if deck else (" WHERE 1", ())
        counts = self.db.execute("""SELECT count(*) AS total,
            count(CASE WHEN m.due_at IS NULL OR m.due_at<=? THEN 1 END) AS due,
            min(CASE WHEN m.due_at>? THEN m.due_at END) AS nextRefreshAt
            FROM cards c LEFT JOIN memory_states m ON m.card_id=c.id""" + where,
            (at, at, *args)).fetchone()
        order = "c.created_at,c.rowid"
        if kind == "review":
            where += " AND (m.due_at IS NULL OR m.due_at<=?)"
            args += (at,)
            order = "m.due_at IS NULL,m.due_at,c.id"
        elif kind == "practice":
            order = "lastStudied," + order
        limit, offset = (5, 0) if kind == "practice" else page(p)
        rows = self.db.execute(SUMMARY + where + " ORDER BY " + order + " LIMIT ? OFFSET ?",
                               (*args, limit, offset))
        result = {**counts, "at": at, "cards": [dict(row) for row in rows]}
        if kind == "list":
            result["decks"] = [dict(row) for row in self.db.execute(
                """SELECT d.id,d.name,d.created_at AS createdAt, count(c.id) AS total,
                   count(CASE WHEN m.due_at IS NULL OR m.due_at<=? THEN c.id END) AS due,
                   min(CASE WHEN m.due_at>? THEN m.due_at END) AS nextRefreshAt
                   FROM decks d LEFT JOIN cards c ON c.deck_id=d.id
                   LEFT JOIN memory_states m ON m.card_id=c.id
                   GROUP BY d.rowid ORDER BY d.created_at,d.rowid""", (at, at))]
        return result
