"""Local-only history for LearningSession. All mutations use short CAS transactions."""
from dataclasses import asdict

from ai import ModelResponse, TextMessage, ToolCall, ToolResult, Usage
from ai.codec import decode, encode
from learning_agent.history import Conflict, Entry, Head, Receipt
from .store import transaction


def _payload(message):
    if isinstance(message, TextMessage) and message.role == "user":
        return "user", {"content": message.content}
    if isinstance(message, ToolResult):
        return "tool", asdict(message)
    if isinstance(message, ModelResponse):
        return "assistant", asdict(message)
    raise Conflict()


def _entry(row):
    if row["format"] != 1:
        raise Conflict()
    payload = decode(row["payload"])
    data = payload["message"]
    sources = tuple(payload["sources"])
    if row["role"] == "user":
        message = TextMessage("user", **data)
    elif row["role"] == "tool":
        message = ToolResult(**data)
    elif row["role"] == "assistant":
        data["tool_calls"] = tuple(ToolCall(**call) for call in data["tool_calls"])
        if data["usage"] is not None:
            data["usage"] = Usage(**data["usage"])
        message = ModelResponse(**data)
    else:
        raise Conflict()
    return Entry(row["seq"], row["id"], row["created_at"], row["run_id"], row["call_id"], message, sources)


class SessionHistory:
    def __init__(self, db):
        self.db = db

    def create(self, head):
        with transaction(self.db):
            self.db.execute("""INSERT INTO learning_sessions
                (id,purpose,service,workspace,revision,status)
                VALUES (:id,:purpose,:service,:workspace,:revision,:status)""", asdict(head))

    def head(self, key):
        row = self.db.execute("SELECT * FROM learning_sessions WHERE id=?", (key,)).fetchone()
        if row is None:
            raise Conflict()
        return Head(**row)

    def list_heads(self):
        return [Head(**row) for row in self.db.execute("SELECT * FROM learning_sessions ORDER BY rowid")]

    def receipt(self, key, operation):
        row = self.db.execute("""SELECT id,signature,revision,result_seq FROM session_receipts
            WHERE session_id=? AND id=?""", (key, operation)).fetchone()
        return Receipt(**row) if row else None

    def page(self, key, after, limit):
        rows = self.db.execute("""SELECT * FROM session_messages
            WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?""", (key, after, limit))
        return [_entry(row) for row in rows]

    def recent(self, key, before):
        rows = self.db.execute("""SELECT * FROM session_messages
            WHERE session_id=? AND seq<? ORDER BY seq DESC""", (key, before))
        for row in rows:
            yield _entry(row)

    def commit(self, previous, head, entry=None, receipt=None, *, effect=None, create=False):
        key = previous.id
        with transaction(self.db):
            if create:
                self.db.execute("""INSERT INTO learning_sessions
                    (id,purpose,service,workspace,revision,status)
                    VALUES (:id,:purpose,:service,:workspace,:revision,:status)""", asdict(previous))
            if self.head(key) != previous:
                raise Conflict()
            if head is None:
                self.db.execute("DELETE FROM learning_sessions WHERE id=?", (key,))
                return
            self.db.execute("""UPDATE learning_sessions SET revision=?,status=?,service=?
                WHERE id=?""", (head.revision, head.status, head.service, key))
            if entry:
                role, data = _payload(entry.message)
                payload = encode({"message": data, "sources": entry.sources})
                self.db.execute("""INSERT INTO session_messages
                    (session_id,seq,id,created_at,run_id,call_id,format,role,payload)
                    VALUES (?,?,?,?,?,?,1,?,?)""", (key, entry.seq, entry.id, entry.created_at,
                                                    entry.run_id, entry.call_id, role, payload))
            if receipt:
                if receipt.result_seq is None:
                    self.db.execute("""INSERT INTO session_receipts
                        (session_id,id,signature,revision) VALUES (?,?,?,?)""",
                                    (key, receipt.id, receipt.signature, receipt.revision))
                else:
                    updated = self.db.execute("""UPDATE session_receipts SET result_seq=?
                        WHERE session_id=? AND id=? AND signature=? AND result_seq IS NULL""",
                                              (receipt.result_seq, key, receipt.id, receipt.signature))
                    if updated.rowcount != 1:
                        raise Conflict()
            if effect:
                effect(head, entry)
