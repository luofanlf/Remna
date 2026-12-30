import json

from .errors import check, require
from .inputs import fields, identifier, integer, new_id, now_ms, reference, size, text
from .scheduler import MODEL, candidates, parse_state
from .store import transaction

TTL = 300000


def compact(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def grading(p):
    if "result" not in p:
        return None
    result = p["result"]
    fields(result, "response feedback")
    require(isinstance(result["response"], str) and size(result["response"]) <= 20000)
    return {**result, "feedback": validate_feedback(result["feedback"])}


def validate_feedback(fb):
    fields(fb, "verdict covered missing errors feedback suggestedRating")
    require(fb["verdict"] in ("correct", "partial", "incorrect", "uncertain"))
    require(fb["suggestedRating"] in ("again", "good", None))
    for key in ("covered", "missing", "errors"):
        require(isinstance(fb[key], list) and len(fb[key]) <= 30
                and all(isinstance(x, str) and size(x) <= 1000 for x in fb[key]))
    return {**fb, "feedback": text(fb["feedback"], 3000)}


class Reviews:
    def __init__(self, db, clock=now_ms):
        self.db = db
        self.clock = clock
        self.pending = {}

    def load(self, ref, now):
        row = self.db.execute("""SELECT c.front,c.back,m.state,m.due_at,m.model,
            coalesce(m.revision,0) AS version FROM cards c
            LEFT JOIN memory_states m ON m.card_id=c.id
            WHERE c.id=? AND c.revision=?""", ref).fetchone()
        check(row and (row["due_at"] is None or row["due_at"] <= now and row["model"] == MODEL))
        return row

    def preview(self, p):
        fields(p, "id revision")
        at, ref = self.clock(), reference(p)
        row = self.load(ref, at)
        previous = parse_state(row["state"], row["due_at"]) if row["state"] is not None else None
        options = candidates(previous, at)
        attempt = new_id()
        self.pending = {key: value for key, value in self.pending.items() if 0 <= at - value[0] <= TTL}
        check(len(self.pending) < 1024)
        self.pending[attempt] = (at, ref, row["version"], options)
        return {"attempt": attempt, "at": at, "back": row["back"],
                "choices": [{"grade": o["grade"], "dueAt": o["dueAt"]} for o in options]}

    def receipt(self, p):
        kind = p.get("kind")
        require(kind in ("review", "practice"))
        fields(p, "kind attempt grade" + (" id revision" if kind == "practice" else ""), "result")
        attempt = identifier(p["attempt"])
        grade = integer(p["grade"], 1, 4)
        result = grading(p)
        if kind == "review":
            row = self.db.execute("SELECT grade,grading FROM review_logs WHERE attempt_id=?", (attempt,)).fetchone()
            if row:
                check(row["grade"] == grade and json.loads(row["grading"] or "null") == result)
        else:
            ref = reference(p)
            row = self.db.execute("SELECT * FROM practice_logs WHERE attempt_id=?", (attempt,)).fetchone()
            if row:
                check((row["card_id"], row["card_revision"]) == ref
                      and json.loads(row["grading"] or "null") == {**(result or {}), "grade": grade})
        return {"committed": bool(row)}

    def confirm(self, p):
        fields(p, "attempt grade", "result")
        attempt, grade = identifier(p["attempt"]), integer(p["grade"], 1, 4)
        result = grading(p)
        with transaction(self.db):
            if self.receipt(dict(p, kind="review"))["committed"]:
                return {"replayed": True}
            check(attempt in self.pending)
            at, ref, version, options = self.pending[attempt]
            chosen = options[grade - 1]
            now = self.clock()
            check(0 <= now - at <= TTL and now < chosen["dueAt"])
            row = self.load(ref, now)
            check(row["version"] == version)
            state = compact(chosen["state"])
            self.db.execute("""INSERT INTO memory_states VALUES(?,?,?,?,?)
                ON CONFLICT(card_id) DO UPDATE SET state=excluded.state,due_at=excluded.due_at,
                revision=excluded.revision,model=excluded.model""",
                (ref[0], state, chosen["dueAt"], version + 1, MODEL))
            self.db.execute("""INSERT INTO review_logs(attempt_id,card_id,card_revision,front,back,
                reviewed_at,grade,before_state,after_state,model,grading) VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (attempt, *ref, row["front"], row["back"], at, grade, row["state"], state, MODEL,
                 compact(result)))
        del self.pending[attempt]
        return {"replayed": False}

    def practice(self, p):
        fields(p, "id revision attempt grade", "result")
        ref, attempt = reference(p), identifier(p["attempt"])
        result = {**(grading(p) or {}), "grade": integer(p["grade"], 1, 4)}
        with transaction(self.db):
            if self.receipt(dict(p, kind="practice"))["committed"]:
                return {"replayed": True}
            check(self.db.execute("SELECT 1 FROM cards WHERE id=? AND revision=?", ref).fetchone())
            self.db.execute("INSERT INTO practice_logs VALUES (?,?,?,?,?)",
                            (attempt, ref[0], self.clock(), ref[1], compact(result)))
        return {"replayed": False}
