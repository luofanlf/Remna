"""Read-only duplicate checks. Reservations live only as long as the parent receipt."""
import asyncio
from dataclasses import dataclass, field

from agent_core.follow_up import FollowUp
from agent_core.steering import Conflict
from ai.codec import decode, encode
from learning_agent.compaction import digest
from .documents import document_id
from .drafts import DocumentMatches
from .errors import Failure, check, require
from .inputs import fields, identifier, integer, text, uuid_value


def result(status, batch=None, checked=0, matches=None):
    return dict(status=status, batchId=batch, checked=checked, matches=matches or [])


@dataclass
class Reservation:
    target: dict
    slot: FollowUp = field(default_factory=FollowUp)
    state: dict = field(default_factory=lambda: result("queued"))
    worker: object = None
    version: int = 0

    def cancel(self):
        if self.worker and not self.worker.done():
            self.worker.cancel()
        self.state = result("cancelled")


class FollowUps:
    def __init__(self, db, interviews, workers):
        self.db = db
        self.interviews = interviews
        self.workers = workers
        self.parents = {}

    def reserve(self, task, p):
        output = task.job.drafts
        check(output is not None)
        fields(p, "taskId operationId expectedRevision action " + " ".join(output.target))
        check(all(p[k] == v for k, v in output.target.items()))
        require(p["action"] in ("checkDuplicates", None))
        operation = uuid_value(p["operationId"])
        expected = integer(p["expectedRevision"])
        reservation = self.parents.setdefault(task.key, Reservation(output.target))
        previous = reservation.slot.child
        try:
            revision, child = reservation.slot.update(operation, expected, p["action"] is not None)
        except Conflict:
            raise Failure(-32004, "State conflict") from None
        if reservation.slot.child != previous:
            reservation.state = result("queued")
        return dict(revision=revision, childTaskId=child)

    def finish(self, task, phase):
        reservation = self.parents.get(task.key)
        if not reservation:
            return
        child = reservation.slot.close(phase == "completed")
        if not child or reservation.state["status"] == "cancelled":
            reservation.cancel()
            return
        output = task.job.drafts
        if not output.versions:
            reservation.state = result("empty", output.batch_id)
            return
        # The parent's terminal notification was scheduled first. Never
        # publish child events on its stream or replace its task.status.
        worker = asyncio.create_task(self._run(reservation, output))
        reservation.worker = worker
        self.workers.add(worker)
        worker.add_done_callback(self.workers.discard)

    async def _run(self, reservation, output):
        reservation.state = result("running", output.batch_id)
        try:
            reservation.version = self.db.total_changes
            await asyncio.sleep(0)
            if "documentId" in output.target:
                value = await self._document(output.target["documentId"], versions=output.versions)
            else:
                value = await self._interview(output.target, output.batch_id, output.versions)
            check(self.db.total_changes == reservation.version)
            reservation.state = value
        except asyncio.CancelledError:
            reservation.state = result("cancelled")
        except Exception:
            reservation.state = result("failed", output.batch_id)
        finally:
            reservation.worker = None

    def status(self, p):
        require("taskId" in p)
        parent = self.parents.get(uuid_value(p["taskId"]))
        check(parent)
        fields(p, "taskId childTaskId " + " ".join(parent.target))
        check(all(p[k] == v for k, v in parent.target.items()))
        check(parent.slot.child == uuid_value(p["childTaskId"]))
        if parent.state["status"] == "completed" and parent.version != self.db.total_changes:
            parent.cancel()
        return parent.state

    def owns(self, child):
        return any(r.slot.child == child for r in self.parents.values())

    def cancel(self, child):
        for r in self.parents.values():
            if r.slot.child == child and r.state["status"] in ("queued", "running"):
                r.cancel()

    def forget(self, parent):
        old = self.parents.pop(parent, None)
        if old:
            old.cancel()

    def revoke(self, session_id=None):
        for parent in list(self.parents):
            if session_id is None or self.parents[parent].target.get("sessionId") == session_id:
                self.forget(parent)

    async def manual(self, p):
        version = self.db.total_changes
        if "documentId" in p:
            fields(p, "documentId cards")
            require(isinstance(p["cards"], list) and 1 <= len(p["cards"]) <= 40000)
            value = await self._document(document_id(p["documentId"]), cards=p["cards"])
        else:
            fields(p, "sessionId interviewId batchId")
            value = await self._interview(p, uuid_value(p["batchId"]))
        check(self.db.total_changes == version)
        return value

    async def _interview(self, target, batch, versions=None):
        key = uuid_value(target["interviewId"])
        row = self.db.execute("""SELECT 1 FROM interview_batches b JOIN interview_reports r ON r.id=b.report_id
            JOIN interviews i ON i.id=r.interview_id WHERE b.id=? AND i.id=? AND i.session_id=? AND r.complete=1""",
            (batch, key, uuid_value(target["sessionId"]))).fetchone()
        check(row)
        matches = []
        rows = self.db.execute("""SELECT id,revision,data FROM interview_drafts
            WHERE batch_id=? AND status='pending' ORDER BY rowid""", (batch,)).fetchall()
        for draft, revision, data in rows:
            check(versions is None or versions.get(draft) == revision)
            names, _ = self.interviews.duplicates(key, draft, decode(data)["front"])
            if names:
                matches.append(dict(id=draft, duplicates=names))
            await asyncio.sleep(0)
        return result("completed" if rows else "empty", batch, len(rows), matches)

    async def _document(self, key, *, versions=None, cards=None):
        index = DocumentMatches()
        if versions is None:
            for n, item in enumerate(cards):
                if n % 128 == 0:
                    await asyncio.sleep(0)
                fields(item, "id front category")
                draft = identifier(item["id"])
                check(self.db.execute("""SELECT 1 FROM drafts WHERE document_id=? AND id=?
                    AND accepted_id IS NULL""", (key, draft)).fetchone())
                index.add(draft, text(item["front"], 4000), text(item["category"], 60))
        else:
            for n, (draft, version) in enumerate(versions.items()):
                if n % 64 == 0:
                    await asyncio.sleep(0)
                row = self.db.execute("""SELECT front,back,category,accepted_id FROM drafts
                    WHERE document_id=? AND id=?""", (key, draft)).fetchone()
                check(row and digest(list(row[:3])) == version)
                if row["accepted_id"] is None:
                    index.add(draft, row["front"], row["category"])
        if not index.candidates:
            return result("empty")
        for _ in index.scan(self.db):
            await asyncio.sleep(0)
        matches = []
        remaining = 4_000_000
        for n, draft in enumerate(index.candidates):
            if n % 128 == 0:
                await asyncio.sleep(0)
            names = index.matches(draft)
            if names:
                match = dict(id=draft, duplicates=names)
                remaining -= len(encode(match).encode()) + 1
                check(remaining > 0)
                matches.append(match)
        return result("completed", None, len(index.candidates), matches)
