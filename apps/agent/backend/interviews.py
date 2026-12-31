"""Single-writer commands for one authorized project and any number of offline interviews."""
from dataclasses import dataclass
import json

from agent_core.steering import Steering
from ai.codec import encode
from learning_agent.interview import LIMIT
from learning_agent.session import Operation
from .errors import check, require
from .inputs import fields, integer, new_id, now_ms, page, text
from .interview_store import InterviewStore, entry, turns
from .interview_runs import InterviewRun
from .tasks import uuid_value


@dataclass
class Access:
    key: str
    id: str
    queue: Steering


COMMANDS = {
    "create": "workspaceId base model topic deckId", "resume": "workspaceId base model",
    "answer": "turnId text finish", "skip": "turnId", "stop": "", "pause": "", "end": "", "delete": "",
    "edit": "id revision deckId front back", "reject": "id revision", "accept": "batchId items"
}


class Interviews:
    def __init__(self, learning, tasks):
        self.learning = learning
        self.sessions, self.db = learning.sessions, learning.services.db
        self.store = InterviewStore(self.db)
        self.tasks = tasks
        self.access = None
        tasks.session_directions = self.directions
        learning.actions["interview"] = self.run

    def methods(self):
        return {"interview.list": self.list, "interview.get": self.get, "interview.command": self.command,
                "interview.evidence": self.evidence,
                "interview.citation": lambda p: self.store.citation(p, self.sessions)}

    def detach(self):
        # Losing the handle is sufficient to pause, including after an unclean exit.
        if self.access:
            key = self.access.key
            self.access.queue.close()
            self.access = None
            if key in self.tasks.active:
                self.tasks.revoke(self.tasks.active[key])
            if self.db.execute("SELECT 1 FROM interviews WHERE session_id=?", (key,)).fetchone():
                self.sessions.open(key).revoke()
            self.learning.bind_workspace(None)

    def authorized(self, session):
        return bool(self.access and self.access.key == session.head.id and session.grant
                    and session.grant.workspace is self.learning.workspace)

    def directions(self, key, grant):
        check(self.access and self.access.key == key and self.access.id == grant)
        check(self.authorized(self.sessions.open(key)))
        return self.access.queue

    def _summary(self, row, state, session):
        ended = session.head.status == "ended"
        return dict(sessionId=session.head.id, topic=entry(session, 1).message.content,
                    project=row["project"], createdAt=row["created_at"],
                    phase="ended" if ended else state["phase"], paused=not ended and not self.authorized(session))

    def list(self, p):
        fields(p, optional="limit offset")
        rows = self.db.execute("SELECT * FROM interviews ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?",
                               page(p, 20))
        return [self._summary(row, json.loads(row["state"]), self.sessions.open(row["session_id"])) for row in rows]

    def get(self, p):
        fields(p, "sessionId", "reportId batchId")
        key = uuid_value(p["sessionId"])
        row, state = self.store.load(key)
        session = self.sessions.open(key)
        report = self.store.report(key, uuid_value(p["reportId"]) if "reportId" in p else None)
        return dict(**self._summary(row, state, session), deckId=row["deck_id"], revision=session.head.revision,
                    grantId=self.access.id if self.authorized(session) else None, service=state["service"],
                    remaining=LIMIT-len(state["turns"]), reason=state.get("reason", ""),
                    unusedDirection=state.get("unused", False), truncated=state.get("truncated", False),
                    contextStart=state.get("start"), turns=turns(session, state),
                    report=report, partial=self.store.report(key, complete=False),
                    **self.store.pages(key, uuid_value(p["batchId"]) if "batchId" in p else None))

    def evidence(self, p):
        fields(p, "sessionId evidenceId")
        key, ref = uuid_value(p["sessionId"]), p["evidenceId"]
        _, state = self.store.load(key)
        session = self.sessions.open(key)
        if not any(ref in t["evidenceIds"] for t in turns(session, state)):
            check(any(ref in item["evidenceIds"] for row in self.db.execute(
                "SELECT data FROM interview_reports WHERE session_id=?", (key,))
                for item in json.loads(row[0])["items"]))
        return self.store.evidence(session, ref)

    async def _grant(self, p, session, op, signature):
        key = p["sessionId"]
        workspace = self.learning.workspace
        check(workspace and workspace.id == uuid_value(p["workspaceId"]))
        config = await self.learning.services.settings.stored("text")
        check(self.learning.workspace is workspace and not self.access)
        check(config["base"] and config["base"] == p["base"] and config["model"] and config["model"] == p["model"])
        label = config["model"] + " · " + config["base"]
        if session is None:
            deck = self.store.deck(p["deckId"])
            state = dict(phase="next", turns=[], service=label)

            def create(head, entry):
                self.db.execute("INSERT INTO interviews VALUES (?,?,?,?,?)",
                                (head.id, now_ms(), workspace.cwd.name or "/", deck, encode(state)))

            session = self.sessions.create("interview", config["version"], workspace, key=key,
                initial=dict(op=op, values=signature, text=text(p["topic"], 500), effect=create))
        else:
            _, state = self.store.load(key)
            state["service"] = label
            check(not session.receipt(op.id))
            session.resume(op, config["version"], workspace, share_history=True, signature=signature,
                           effect=lambda head, entry: self.store.save(key, state))
        last = state["turns"][-1] if state["turns"] else {}
        step = len(state["turns"]) + 1
        allowed = state["phase"] in ("next", "answer") and step <= LIMIT
        self.access = Access(key, new_id(), Steering(last.get("direction", ""), step if allowed else None))
        return {"revision": session.head.revision}

    async def command(self, p):
        action = p.get("action")
        require(isinstance(action, str) and action in COMMANDS)
        fields(p, "action sessionId operationId expectedRevision " + COMMANDS[action])
        key = uuid_value(p["sessionId"])
        op = Operation(uuid_value(p["operationId"]), integer(p["expectedRevision"]))
        # Only the digest enters the receipt. Never persist a workspace or grant token.
        signature = ("interview.command", json.dumps(p, sort_keys=True, ensure_ascii=False))
        exists = self.db.execute("SELECT 1 FROM interviews WHERE session_id=?", (key,)).fetchone()
        if not exists:
            if action == "delete":
                return {"revision": op.expected_revision + 1}
            check(action == "create" and op.expected_revision == 0)
            return await self._grant(p, None, op, signature)
        session = self.sessions.open(key)
        if action == "delete":
            check(op.expected_revision == session.head.revision and not session.receipt(op.id))
            if self.authorized(session):
                self.detach()
            session.delete(op)
            return {"revision": op.expected_revision + 1}
        receipt, repeated = session.operation(op, *signature)
        if repeated:
            return {"revision": receipt.revision}
        check(action != "create")
        if action == "resume":
            return await self._grant(p, session, op, signature)
        _, state = self.store.load(key)
        if action in ("pause", "end"):
            if self.authorized(session):
                self.detach()
            if action == "pause":
                session.pause(op, signature=signature)
            else:
                def abandon(head, entry):
                    self.db.execute("""UPDATE interview_drafts SET status='rejected',revision=revision+1
                        WHERE status='pending' AND batch_id IN (SELECT b.id FROM interview_batches b
                        JOIN interview_reports r ON r.id=b.report_id WHERE r.session_id=?)""", (key,))
                session.end(op, signature=signature, effect=abandon)
            return {"revision": receipt.revision}
        check(key not in self.tasks.active)
        if action in ("edit", "reject", "accept"):
            def save(head, entry):
                if action == "accept":
                    self.store.accept(key, p)
                else:
                    self.store.modify(key, p)
            session.submit(op, signature, effect=save)
        else:
            check(self.authorized(session) and state["phase"] in ("next", "answer"))
            records = state["turns"]
            answer = None
            if action != "stop":
                check(state["phase"] == "answer" and p["turnId"] == "t" + str(len(records)))
                if action == "answer":
                    require(type(p["finish"]) is bool)
                    text(p["text"], 4000)
                    require(len(p["text"].encode("utf-16-le")) <= 8000)
                    answer = p["text"]
                else:
                    records[-1]["skipped"] = True
            finish = action == "stop" or p.get("finish") or len(records) == LIMIT
            state["phase"] = "review" if finish else "next"
            if finish:
                state["frozen"] = receipt.revision
                state["unused"] = self.access.queue.state.pending is not None

            def record(head, row):
                if row:
                    records[-1]["answer"] = row.seq
                self.store.save(key, state)

            session.submit(op, signature, text=answer, effect=record)
            if finish:
                self.access.queue.close()
        return {"revision": receipt.revision}

    def run(self, task_id, p):
        action = p.get("action")
        require(action in ("next", "review", "cards"))
        extra = " reportId reportVersion pointIds" if action == "cards" else ""
        fields(p, "sessionId expectedRevision grantId action" + extra)
        key = uuid_value(p["sessionId"])
        queue = self.directions(key, uuid_value(p["grantId"]))
        check(key not in self.tasks.active)
        session = self.sessions.open(key)
        op = Operation(task_id, integer(p["expectedRevision"], 1))
        signature = ("interview.run", json.dumps(p, sort_keys=True, ensure_ascii=False))
        _, repeated = session.operation(op, *signature)
        check(not repeated)
        return InterviewRun(self.learning, self.store, session, queue, op, signature, p).job()
