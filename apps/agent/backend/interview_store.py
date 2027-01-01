"""Local interview read models. Evidence resolves to immutable M10 messages, never to live files."""
from hashlib import sha256

from ai import ModelResponse, TextMessage, ToolResult
from ai.codec import decode, encode
from learning_agent.interview import card_search, normalize
from learning_agent.tools import clip
from .errors import check, require
from .inputs import fields, identifier, integer, new_id, now_ms, reference, text, uuid_value
from .library import insert_card

INTERVIEW_ROWS = """SELECT i.*,s.project_id,s.workspace_name,s.source_deck_id,p.name project_name
    FROM interviews i JOIN interview_session_projects s ON s.session_id=i.session_id
    JOIN interview_projects p ON p.id=s.project_id """


def entry(session, seq):
    rows = session.page(seq - 1, 1)
    check(rows and rows[0].seq == seq)
    return rows[0]


def topic_text(session, row, state):
    content = entry(session, row["topic_seq"]).message.content
    return decode(content)["topic"] if "importSeq" in state else content


def turns(session, state):
    if "importSeq" in state:
        # A paste is one user submission. Never deserialize it as a sequence
        # of agent messages or allow pasted roles to create tool results.
        message = entry(session, state["importSeq"]).message
        check(isinstance(message, TextMessage) and message.role == "user")
        return [dict(pair, turnId=f"t{n}", parentTurnId=None, focus="", evidenceIds=[],
                     direction="", skipped=False)
                for n, pair in enumerate(decode(message.content)["pairs"], 1)]
    result = []
    for n, turn in enumerate(state["turns"], 1):
        question = entry(session, turn["question"])
        check(isinstance(question.message, ModelResponse) and not question.message.tool_calls)
        value = decode(question.message.content)
        answer = None
        if "answer" in turn:
            message = entry(session, turn["answer"]).message
            check(isinstance(message, TextMessage) and message.role == "user" and message.content.strip()
                  and not turn["skipped"] and turn["question"] < turn["answer"])
            answer = message.content
        result.append(dict(turnId=f"t{n}", question=value["question"].strip(), focus=value["focus"].strip(),
                           parentTurnId=value["parentTurnId"], evidenceIds=value["evidenceIds"],
                           direction=turn["direction"], skipped=turn["skipped"],
                           answer=answer))
    return result


class InterviewStore:
    def __init__(self, db):
        self.db = db
        db.create_function("interview_normalize", 1, normalize)

    def load(self, key, session_id):
        row = self.db.execute(INTERVIEW_ROWS + "WHERE i.id=? AND i.session_id=?", (key, session_id)).fetchone()
        check(row)
        return row, decode(row["state"])

    def save(self, key, state):
        check(self.db.execute("UPDATE interviews SET state=? WHERE id=?", (encode(state), key)).rowcount)

    def card_tools(self, row):
        deck = row["source_deck_id"]
        if not deck:
            return ()

        def search(args):
            word, offset = args["keyword"], args["offset"]
            # No deck selector, study history, source documents or unrelated card IDs.
            rows = self.db.execute("""SELECT front,back FROM cards WHERE deck_id=?
                AND (?='' OR instr(remna_lower(front),?) OR instr(remna_lower(back),?))
                ORDER BY rowid LIMIT 4 OFFSET ?""", (deck, word, word, word, offset)).fetchall()
            items = []
            for front, back in rows[:3]:
                question, answer = clip(front, 400), clip(back, 1200)
                items.append(dict(front=question, back=answer, partial=question != front or answer != back))
            return dict(items=items, nextOffset=offset+3 if len(rows) > 3 else None)

        return (card_search(search),)

    def create(self, key, head, topic, project, deck, state):
        check(not self.db.execute("SELECT 1 FROM interviews WHERE id=?", (key,)).fetchone())
        self.db.execute("""INSERT INTO interviews
            SELECT ?,?,COALESCE(MAX(number),0)+1,?,?,?,?,? FROM interviews WHERE session_id=?""",
            (key, head.id, topic.seq, now_ms(), project, deck, encode(state), head.id))

    def info(self, session_id):
        row = self.db.execute("""SELECT count(*),
            max(json_extract(state,'$.phase') IN ('answer','next')),
            (SELECT count(*) FROM interview_drafts d JOIN interview_batches b ON d.batch_id=b.id
             JOIN interview_reports r ON r.id=b.report_id JOIN interviews i ON r.interview_id=i.id
             WHERE i.session_id=? AND d.status='pending'),
            (SELECT count(*) FROM interview_summaries c JOIN interviews i ON c.interview_id=i.id
             WHERE i.session_id=?)
            FROM interviews WHERE session_id=?""", (session_id,)*3).fetchone()
        return dict(count=row[0], asking=bool(row[1]), pending=row[2], summaries=row[3])

    def clear_summaries(self, session_id):
        self.db.execute("""DELETE FROM interview_summaries WHERE interview_id IN
            (SELECT id FROM interviews WHERE session_id=?)""", (session_id,))

    def group(self, session, ref):
        require(isinstance(ref, str) and len(ref) <= 60)
        seq = integer(int(ref.split("-")[0][1:]), 1)
        row = self.db.execute("""SELECT seq FROM session_messages WHERE session_id=?
            AND seq<? AND role='assistant' ORDER BY seq DESC LIMIT 1""", (session.head.id, seq)).fetchone()
        check(row)
        first = entry(session, row[0])
        check(isinstance(first.message, ModelResponse) and first.message.tool_calls and not first.incomplete)
        calls = first.message.tool_calls
        check(first.seq < seq <= first.seq + len(calls))
        results = session.page(first.seq, len(calls))
        value = results[seq - first.seq - 1]
        check(isinstance(value.message, ToolResult) and decode(value.message.content).get("evidenceId") == ref)
        return [first, *results], value, calls[seq - first.seq - 1]

    def evidence(self, session, ref):
        _, row, call = self.group(session, ref)
        return dict(tool=call.name, arguments=call.arguments, result=decode(row.message.content),
                    createdAt=row.created_at)

    def groups(self, session, ids, *, selected_only=False):
        groups = {}
        for ref in dict.fromkeys(ids):
            rows, _, _ = self.group(session, ref)
            if selected_only:
                # Free-form text alongside a tool call can quote unrelated answers.
                # Keep such groups local, as with any unselected sibling result.
                if rows[0].message.content or any(
                        decode(r.message.content).get("evidenceId") not in ids for r in rows[1:]):
                    continue
            groups[rows[0].seq] = rows
        return groups

    def question_history(self, session, record):
        question = entry(session, record["question"])
        rows = self.db.execute("""SELECT seq FROM session_messages WHERE session_id=?
            AND call_id=? AND seq<? ORDER BY seq""", (session.head.id, question.call_id, question.seq))
        previous = [row[0] for row in rows]
        groups = session.page(previous[0] - 1, len(previous)) if previous else []
        check(not any(r.incomplete for r in groups))
        group = [question]
        if record.get("answer"):
            group.append(entry(session, record["answer"]))
        return group, groups

    def report(self, key, report_id=None, *, complete=True, frozen=None):
        sql = "SELECT * FROM interview_reports WHERE interview_id=? AND complete=?"
        args = [key, complete]
        if report_id is not None:
            sql += " AND id=?"
            args.append(report_id)
        row = self.db.execute(sql + " ORDER BY version DESC LIMIT 1", args).fetchone()
        check(row or report_id is None)
        if not row:
            return None
        report = decode(row["data"])
        check(report["reportId"] == row["id"] and report["version"] == row["version"])
        check(frozen is None or frozen == row["frozen_revision"])
        return report

    def save_review(self, key, previous, result, total, frozen):
        report = self.report(key, complete=False, frozen=frozen)
        if not report:
            report = dict(reportId=new_id(), version=previous["version"] + 1 if previous else 1,
                          summary="", coveredTurnIds=[], items=[], points=[])
            self.db.execute("INSERT INTO interview_reports VALUES (?,?,?,0,?,?)",
                            (report["reportId"], key, report["version"], "{}", frozen))
        report["summary"] = (report["summary"] + "\n" + result["summary"]).strip()
        for item in result["items"]:
            check(item["turnId"] not in report["coveredTurnIds"])
            report["items"].append(item)
            report["coveredTurnIds"].append(item["turnId"])
        for point in result["points"]:
            report["points"].append(dict(point, pointId="p" + str(len(report["points"]) + 1)))
        complete = report["coveredTurnIds"] == total
        check(total[:len(report["items"])] == report["coveredTurnIds"])
        self.db.execute("UPDATE interview_reports SET complete=?,data=?,frozen_revision=? WHERE id=?",
                        (complete, encode(report), frozen, report["reportId"]))
        if complete:
            self.db.execute("DELETE FROM interview_summaries WHERE interview_id=?", (key,))
        return complete

    def save_batch(self, deck, report, point_ids, result, output):
        batch_id = output.batch_id = new_id()
        self.db.execute("INSERT INTO interview_batches VALUES (?,?,?,?)",
                        (batch_id, report["reportId"], encode({"ids": point_ids}), result["emptyReason"]))
        for draft in result["drafts"]:
            key = new_id()
            output.versions[key] = 1
            self.db.execute("INSERT INTO interview_drafts VALUES (?,?,1,?,?,'pending',NULL)",
                            (key, batch_id, encode(draft), deck))

    def duplicates(self, key, draft_id, front):
        value = normalize(front)
        rows = self.db.execute("""SELECT c.id,c.revision,c.deck_id,d.name FROM cards c
              JOIN decks d ON d.id=c.deck_id WHERE interview_normalize(c.front)=?
            UNION ALL
            SELECT i.id,i.revision,i.deck_id,d.name FROM interview_drafts i
              JOIN interview_batches b ON b.id=i.batch_id JOIN interview_reports r ON r.id=b.report_id
              LEFT JOIN decks d ON d.id=i.deck_id
            WHERE r.interview_id=? AND i.status='pending' AND i.id!=?
              AND interview_normalize(json_extract(i.data,'$.front'))=?
            ORDER BY 1""", (value, key, draft_id, value))
        matches = [tuple(row) for row in rows]
        return sorted({row[3] or "已删除分类" for row in matches}), sha256(encode(matches).encode()).hexdigest()

    def pages(self, key, batch_id):
        reports = [dict(row) for row in self.db.execute("""SELECT id,version FROM interview_reports
            WHERE interview_id=? AND complete=1 ORDER BY version DESC""", (key,))]
        batches = [dict(row) for row in self.db.execute("""SELECT b.id,r.version,
            (SELECT count(*) FROM interview_drafts WHERE batch_id=b.id AND status='pending') pending
            FROM interview_batches b JOIN interview_reports r ON r.id=b.report_id
            WHERE r.interview_id=? ORDER BY b.rowid DESC""", (key,))]
        if batch_id is None and batches:
            batch_id = batches[0]["id"]
        batch = version = None
        if batch_id:
            check(any(b["id"] == batch_id for b in batches))
            row = self.db.execute("SELECT * FROM interview_batches WHERE id=?", (batch_id,)).fetchone()
            version = self.report(key, row["report_id"])
            drafts = []
            for item in self.db.execute("SELECT * FROM interview_drafts WHERE batch_id=? ORDER BY rowid", (batch_id,)):
                data = decode(item["data"])
                names, token = self.duplicates(key, item["id"], data["front"]) if item["status"] == "pending" else ([], "")
                drafts.append(dict(data, id=item["id"], deckId=item["deck_id"], revision=item["revision"],
                                   status=item["status"], duplicates=names, duplicateKey=token))
            batch = dict(id=batch_id, pointIds=decode(row["points"])["ids"], drafts=drafts,
                         emptyReason=row["empty_reason"])
        return dict(reports=reports, batches=batches, batch=batch, batchReport=version)

    def _pending(self, key, item):
        row = self.db.execute("""SELECT i.* FROM interview_drafts i JOIN interview_batches b ON b.id=i.batch_id
            JOIN interview_reports r ON r.id=b.report_id WHERE r.interview_id=? AND i.id=? AND i.revision=?
            AND i.status='pending'""", (key, *reference(item))).fetchone()
        check(row)
        return row

    def deck(self, deck):
        check(self.db.execute("SELECT 1 FROM decks WHERE id=?", (identifier(deck),)).fetchone())
        return deck

    def destination(self, deck):
        # Creating a project or a draft need not create a flashcard category.
        # Editing and accepting a draft still require an existing category.
        return "" if deck == "" else self.deck(uuid_value(deck))

    def modify(self, key, command):
        row = self._pending(key, command)
        if command["action"] == "reject":
            self.db.execute("UPDATE interview_drafts SET status='rejected',revision=revision+1 WHERE id=?",
                            (row["id"],))
            return
        data = dict(decode(row["data"]), front=text(command["front"], 4000), back=text(command["back"], 20000))
        self.db.execute("UPDATE interview_drafts SET data=?,deck_id=?,revision=revision+1 WHERE id=?",
                        (encode(data), self.deck(command["deckId"]), row["id"]))

    def accept(self, key, command):
        items = command["items"]
        require(isinstance(items, list) and 1 <= len(items) <= 10)
        pending = {}
        for item in items:
            fields(item, "id revision front back deckId duplicateKey allowDuplicate")
            row = self._pending(key, item)
            data = decode(row["data"])
            check(row["id"] not in pending and row["batch_id"] == command["batchId"])
            check((data["front"], data["back"], row["deck_id"]) == (item["front"], item["back"], item["deckId"]))
            self.deck(item["deckId"])
            names, token = self.duplicates(key, item["id"], data["front"])
            require(type(item["allowDuplicate"]) is bool)
            check(token == item["duplicateKey"] and (not names or item["allowDuplicate"]))
            pending[item["id"]] = item
        # Validate the whole selection before any insert changes the duplicate set.
        for draft_id, item in pending.items():
            card = insert_card(self.db, item["deckId"], item["front"], item["back"], now_ms())
            self.db.execute("""UPDATE interview_drafts SET status='accepted',card_id=?,revision=revision+1
                WHERE id=?""", (card["id"], draft_id))

    def citation(self, p, sessions):
        fields(p, "id revision")
        card, revision = reference(p)
        row = self.db.execute("""SELECT s.session_id,r.interview_id,s.topic_seq,r.data AS report,i.data AS draft
            FROM cards c JOIN interview_drafts i ON c.id=i.card_id
            JOIN interview_batches b ON i.batch_id=b.id JOIN interview_reports r ON b.report_id=r.id
            JOIN interviews s ON s.id=r.interview_id WHERE c.id=? AND c.revision=?""", (card, revision)).fetchone()
        if not row:
            return None
        key = row["session_id"]
        session = sessions.open(key)
        _, state = self.load(row["interview_id"], key)
        ids = decode(row["draft"])["turnIds"]
        report = decode(row["report"])
        return dict(sessionId=key, interviewId=row["interview_id"], stale=revision != 1, version=report["version"],
                    topic=topic_text(session, row, state), imported="importSeq" in state,
                    turns=[t for t in turns(session, state) if t["turnId"] in ids],
                    items=[i for i in report["items"] if i["turnId"] in ids])
