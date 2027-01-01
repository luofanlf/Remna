"""Single-writer commands for one authorized project and any number of offline interviews."""
from dataclasses import dataclass
import json

from agent_core.steering import Steering
from ai.codec import encode
from learning_agent.interview import LIMIT
from learning_agent.session import Operation
from .errors import check, require
from .inputs import fields, integer, new_id, page, size, text, uuid_value
from .interview_projects import InterviewProjects, check_question_source
from .interview_store import INTERVIEW_ROWS, topic_text, turns
from .interview_runs import InterviewRun
from .interview_memory import prepare


@dataclass
class Access:
    key: str
    interview: str
    id: str
    queue: Steering


COMMANDS = {
    "create": "projectId projectRevision base model topic deckId", "resume": "sourceDeckId base model",
    "import": "projectId projectRevision base model topic deckId pairs", "resumeImport": "base model",
    "again": "grantId newInterviewId topic deckId", "clearSummaries": "",
    "answer": "turnId text finish", "skip": "turnId", "stop": "", "pause": "", "end": "", "delete": "",
    "edit": "id revision deckId front back", "reject": "id revision", "accept": "batchId items"
}


def imported_source(topic, pairs):
    require(isinstance(pairs, list) and 1 <= len(pairs) <= LIMIT)
    for pair in pairs:
        fields(pair, "question answer", "reference")
        for field, maximum in (("question", 800), ("answer", 4000), ("reference", 2000)):
            if field in pair:
                text(pair[field], maximum)
                require(size(pair[field]) <= maximum)
    return encode(dict(topic=topic, pairs=pairs))


class Interviews:
    def __init__(self, learning, tasks, store):
        self.learning = learning
        self.sessions, self.db = learning.sessions, learning.services.db
        self.store = store
        self.projects = InterviewProjects(learning)
        self.tasks = tasks
        self.access = None
        tasks.session_directions = self.directions
        learning.actions["interview"] = self.run

    def methods(self):
        return {**self.projects.methods(),
                "interview.list": self.list, "interview.get": self.get, "interview.command": self.command,
                "interview.evidence": self.evidence, "interview.release": self.release,
                "interview.citation": lambda p: self.store.citation(p, self.sessions)}

    def release(self, p):
        fields(p, "sessionId interviewId grantId")
        target = tuple(uuid_value(p[k]) for k in ("sessionId", "interviewId", "grantId"))
        current = self.access
        if current and target == (current.key, current.interview, current.id):
            self.detach()

    def deck_deleted(self, deck):
        # Moving cards on category deletion must never transfer an active grant.
        if self.access:
            row, _ = self.store.load(self.access.interview, self.access.key)
            if row["source_deck_id"] == deck:
                self.detach()

    def detach(self):
        # Losing the handle is sufficient to pause, including after an unclean exit.
        if self.access:
            key = self.access.key
            self.access.queue.close()
            self.tasks.follow_ups.revoke(key)
            self.access = None
            if key in self.tasks.active:
                self.tasks.revoke(self.tasks.active[key])
            if self.db.execute("SELECT 1 FROM interviews WHERE session_id=?", (key,)).fetchone():
                self.sessions.open(key).revoke()
            self.learning.bind_workspace(None)

    def authorized(self, session, interview=None):
        return bool(self.access and self.access.key == session.head.id and session.grant
                    and (interview is None or interview == self.access.interview)
                    and session.grant.workspace is self.learning.workspace)

    def directions(self, key, interview, grant):
        check(self.access and self.access.key == key and self.access.id == grant)
        check(self.authorized(self.sessions.open(key), interview))
        return self.access.queue

    def _summary(self, row, state, session):
        ended = session.head.status == "ended"
        return dict(sessionId=session.head.id, interviewId=row["id"], number=row["number"],
                    topic=topic_text(session, row, state), imported="importSeq" in state,
                    projectId=row["project_id"], project=row["project_name"], createdAt=row["created_at"],
                    workspaceName=row["workspace_name"], sourceDeckId=row["source_deck_id"],
                    phase="ended" if ended else state["phase"], paused=not ended and not self.authorized(session, row["id"]))

    def list(self, p):
        fields(p, optional="limit offset")
        rows = self.db.execute(INTERVIEW_ROWS + "ORDER BY i.created_at DESC,i.rowid DESC LIMIT ? OFFSET ?",
                               page(p, 20))
        return [self._summary(row, json.loads(row["state"]), self.sessions.open(row["session_id"])) for row in rows]

    def get(self, p):
        fields(p, "sessionId interviewId", "reportId batchId")
        key = uuid_value(p["sessionId"])
        interview = uuid_value(p["interviewId"])
        row, state = self.store.load(interview, key)
        session = self.sessions.open(key)
        report = self.store.report(interview, uuid_value(p["reportId"]) if "reportId" in p else None)
        context = dict(sources=[], fingerprint="", canSummarize=False)
        if self.authorized(session, interview) and state["phase"] == "next" and key not in self.tasks.active:
            context = prepare(self.learning, self.store, session, row, state,
                              self.access.queue, self.access.id).preview()
        return dict(**self._summary(row, state, session), deckId=row["deck_id"], revision=session.head.revision,
                    grantId=self.access.id if self.authorized(session, interview) else None, service=state["service"],
                    sessionInfo=self.store.info(key), context=context,
                    remaining=0 if "importSeq" in state else LIMIT-len(state["turns"]),
                    reason=state.get("reason", ""),
                    unusedDirection=state.get("unused", False), truncated=state.get("truncated", False),
                    contextStart=state.get("start"), turns=turns(session, state),
                    report=report, partial=self.store.report(interview, complete=False),
                    **self.store.pages(interview, uuid_value(p["batchId"]) if "batchId" in p else None))

    def evidence(self, p):
        fields(p, "sessionId interviewId evidenceId")
        key, ref = uuid_value(p["sessionId"]), p["evidenceId"]
        interview = uuid_value(p["interviewId"])
        _, state = self.store.load(interview, key)
        session = self.sessions.open(key)
        if not any(ref in t["evidenceIds"] for t in turns(session, state)):
            check(any(ref in item["evidenceIds"] for row in self.db.execute(
                "SELECT data FROM interview_reports WHERE interview_id=?", (interview,))
                for item in json.loads(row[0])["items"]))
        return self.store.evidence(session, ref)

    async def _grant(self, p, session, op, signature):
        key = p["sessionId"]
        workspace = self.learning.workspace
        imported = p["action"] in ("import", "resumeImport")
        if "workspaceId" in p:
            check(workspace and workspace.id == uuid_value(p["workspaceId"]))
        else:
            check(workspace is None)
        config = await self.learning.services.settings.stored("text")
        check(self.learning.workspace is workspace and not self.access)
        check(config["base"] and config["base"] == p["base"] and config["model"] and config["model"] == p["model"])
        label = config["model"] + " · " + config["base"]
        if session is None:
            interview = key
            state = dict(phase="next", turns=[], service=label)
            deck = self.store.destination(p["deckId"])

            topic = text(p["topic"], 500)
            if imported:
                topic = imported_source(topic, p["pairs"])

            def create(head, source):
                if imported:
                    state.update(phase="review", frozen=head.revision, importSeq=source.seq)
                project = self.projects.bind(head, p, imported)
                self.store.create(interview, head, source, project, deck, state)

            session = self.sessions.create("interview", config["version"], workspace, key=key,
                initial=dict(op=op, values=signature, text=topic, effect=create))
        else:
            interview = p["interviewId"]
            row, state = self.store.load(interview, key)
            check(imported == ("importSeq" in state))
            if not imported:
                check(p["sourceDeckId"] == row["source_deck_id"])
                check(workspace or row["source_deck_id"])
                if row["source_deck_id"]:
                    self.store.deck(row["source_deck_id"])
                if state["phase"] == "next" and not state["turns"]:
                    check_question_source(self.db, workspace, row["source_deck_id"])
            state["service"] = label
            check(not session.receipt(op.id))
            session.resume(op, config["version"], workspace, share_history=True, signature=signature,
                           effect=lambda head, entry: self.store.save(interview, state))
        self._activate(key, interview, state)
        return {"revision": session.head.revision, "grantId": self.access.id}

    def _activate(self, key, interview, state):
        if self.access:
            self.access.queue.close()
        last = state["turns"][-1] if state["turns"] else {}
        step = len(state["turns"]) + 1
        allowed = state["phase"] in ("next", "answer") and step <= LIMIT
        self.access = Access(key, interview, new_id(), Steering(last.get("direction", ""), step if allowed else None))

    def _again(self, session, op, signature, p, row, state):
        self.directions(session.head.id, row["id"], uuid_value(p["grantId"]))
        check("importSeq" not in state and not self.store.info(session.head.id)["asking"])
        check_question_source(self.db, session.head.workspace, row["source_deck_id"])
        new = uuid_value(p["newInterviewId"])
        deck = self.store.destination(p["deckId"])
        initial = dict(phase="next", turns=[], service=state["service"])

        def create(head, topic):
            self.store.create(new, head, topic, row["project_name"], deck, initial)

        session.submit(op, signature, text=text(p["topic"], 500), effect=create)
        self._activate(session.head.id, new, initial)

    async def command(self, p):
        action = p.get("action")
        require(isinstance(action, str) and action in COMMANDS)
        creating = action in ("create", "import")
        fields(p, "action sessionId operationId expectedRevision " + COMMANDS[action]
               + ("" if creating else " interviewId"), "workspaceId" if action in ("create", "resume") else "")
        key = uuid_value(p["sessionId"])
        op = Operation(uuid_value(p["operationId"]), integer(p["expectedRevision"]))
        # Only the digest enters the receipt. Never persist a workspace or grant token.
        signature = ("interview.command", json.dumps(p, sort_keys=True, ensure_ascii=False))
        exists = self.db.execute("SELECT 1 FROM interviews WHERE session_id=?", (key,)).fetchone()
        if not exists:
            if action == "delete":
                return {"revision": op.expected_revision + 1}
            check(creating and op.expected_revision == 0)
            return await self._grant(p, None, op, signature)
        session = self.sessions.open(key)
        interview = key if creating else uuid_value(p["interviewId"])
        row, state = self.store.load(interview, key)
        if action == "delete":
            check(op.expected_revision == session.head.revision and not session.receipt(op.id))
            if self.authorized(session):
                self.detach()
            session.delete(op)
            return {"revision": op.expected_revision + 1}
        receipt, repeated = session.operation(op, *signature)
        if repeated:
            return {"revision": receipt.revision}
        check(not creating)
        if action in ("resume", "resumeImport"):
            return await self._grant(p, session, op, signature)
        if action in ("pause", "end"):
            if action == "pause" and self.authorized(session):
                check(self.authorized(session, interview))
            if self.authorized(session):
                self.detach()
            if action == "pause":
                session.pause(op, signature=signature)
            else:
                def abandon(head, entry):
                    self.db.execute("""UPDATE interview_drafts SET status='rejected',revision=revision+1
                        WHERE status='pending' AND batch_id IN (SELECT b.id FROM interview_batches b
                        JOIN interview_reports r ON r.id=b.report_id JOIN interviews i ON i.id=r.interview_id WHERE i.session_id=?)""", (key,))
                session.end(op, signature=signature, effect=abandon)
            return {"revision": receipt.revision}
        check(key not in self.tasks.active)
        if action == "again":
            self._again(session, op, signature, p, row, state)
            return {"revision": receipt.revision, "grantId": self.access.id}
        elif action == "clearSummaries":
            session.submit(op, signature, effect=lambda head, entry: self.store.clear_summaries(key))
        elif action in ("edit", "reject", "accept"):
            def save(head, entry):
                if action == "accept":
                    self.store.accept(interview, p)
                else:
                    self.store.modify(interview, p)
            session.submit(op, signature, effect=save)
        else:
            check(self.authorized(session, interview) and state["phase"] in ("next", "answer"))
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
                self.store.save(interview, state)

            session.submit(op, signature, text=answer, effect=record)
            if finish:
                self.access.queue.close()
        return {"revision": receipt.revision}

    def run(self, task_id, p):
        action = p.get("action")
        require(action in ("next", "review", "cards"))
        extra = " reportId reportVersion pointIds" if action == "cards" else ""
        fields(p, "sessionId interviewId expectedRevision grantId action" + extra,
               "history" if action == "next" else "")
        if "history" in p:
            fields(p["history"], "fingerprint summarize")
            require(type(p["history"]["summarize"]) is bool)
        key = uuid_value(p["sessionId"])
        queue = self.directions(key, uuid_value(p["interviewId"]), uuid_value(p["grantId"]))
        check(key not in self.tasks.active)
        session = self.sessions.open(key)
        op = Operation(task_id, integer(p["expectedRevision"], 1))
        signature = ("interview.run", json.dumps(p, sort_keys=True, ensure_ascii=False))
        _, repeated = session.operation(op, *signature)
        check(not repeated)
        return InterviewRun(self.learning, self.store, session, queue, op, signature, p).job()
