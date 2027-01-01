"""Map v2 requests to jobs. Ephemeral previews never affect committed progress."""
import asyncio
from hashlib import sha256
import json
from collections import OrderedDict
from dataclasses import dataclass

from agent_core.steering import Conflict
from ai import ModelError
from learning_agent.agent import Job

from .errors import Failure, check, require
from .documents import document_id
from .inputs import fields, integer, size, uuid_value
from .follow_up import FollowUps


def task_id(params):
    require("taskId" in params)
    return uuid_value(params["taskId"])


@dataclass
class Task:
    key: str
    kind: str
    job: Job
    seq: int = 0
    worker: object = None
    previews: bool = False
    revision: int = 0


class Tasks:
    def __init__(self, learning, instance, notify, interviews):
        self.learning = learning
        self.instance = instance
        self.notify = notify
        self.active = {}
        self.finished = OrderedDict()
        self.latest = {}
        self.workers = set()
        self.follow_ups = FollowUps(learning.services.db, interviews, self.workers)
        self.session_directions = None
        self._interview_requests = {}

    def methods(self):
        return {"task.start": self.start, "task.status": self.status, "task.cancel": self.cancel,
                "task.steering": self.steering, "task.steer": self.steer,
                "task.followUp": self.follow_up, "task.followUpStatus": self.follow_ups.status,
                "draft.check": self.follow_ups.manual}

    def follow_up(self, p):
        key = task_id(p)
        task = next((item for item in self.active.values() if item.key == key), None)
        check(task)
        return self.follow_ups.reserve(task, p)

    def _directions(self, p):
        if "sessionId" in p:
            check(self.session_directions)
            return self.session_directions(uuid_value(p["sessionId"]), uuid_value(p["interviewId"]),
                                           uuid_value(p["grantId"]))
        key = task_id(p)
        document = document_id(p["documentId"])
        task = next((item for item in self.active.values() if item.key == key), None)
        check(task and task.job.document_id == document and task.job.steering is not None)
        return task.job.steering

    @staticmethod
    def _snapshot(state):
        return dict(revision=state.revision, active=state.active, pending=state.pending,
                    nextSection=state.next_step)

    def steering(self, p):
        fields(p, "sessionId interviewId grantId" if "sessionId" in p else "taskId documentId")
        return self._snapshot(self._directions(p).state)

    def steer(self, p):
        target = "sessionId interviewId grantId" if "sessionId" in p else "taskId documentId"
        fields(p, target + " operationId expectedRevision instruction")
        operation = uuid_value(p["operationId"])
        expected = integer(p["expectedRevision"])
        value = p["instruction"]
        require(value is None or (isinstance(value, str) and size(value) <= 500))
        try:
            return self._snapshot(self._directions(p).update(operation, expected, value))
        except Conflict:
            raise Failure(-32004, "State conflict") from None

    def event(self, task, phase, **data):
        task.seq += 1
        event = dict(instanceId=self.instance, taskId=task.key, kind=task.kind,
                     seq=task.seq, type=phase, **data)
        self.latest[task.key] = event
        self._notify(event)

    def _notify(self, event):
        # The start acknowledgement is written before the first notification.
        public = {k: v for k, v in event.items() if k != "feedback"}
        asyncio.get_running_loop().call_soon(self.notify, public)

    def finish(self, task, phase, **data):
        if self.active.get(task.job.scope) is not task:
            return
        del self.active[task.job.scope]
        if task.job.steering is not None:
            task.job.steering.close()
        if task.job.on_finish:
            task.job.on_finish(phase)
        self.event(task, phase, **data)
        self.follow_ups.finish(task, phase)
        self.finished[task.key] = None
        if len(self.finished) > 64:
            oldest, _ = self.finished.popitem(last=False)
            self.latest.pop(oldest, None)
            self._interview_requests.pop(oldest, None)
            self.follow_ups.forget(oldest)

    def status(self, p):
        fields(p, "taskId")
        key = task_id(p)
        check(key in self.latest)
        return self.latest[key]

    def revoke(self, task):
        self.finish(task, "cancelled")
        task.job.abort()
        task.worker.cancel()

    def cancel(self, p):
        fields(p, "taskId")
        key = task_id(p)
        self.follow_ups.cancel(key)
        for task in list(self.active.values()):
            if task.key == key:
                self.revoke(task)

    def cancel_all(self):
        self.follow_ups.revoke()
        for task in list(self.active.values()):
            self.revoke(task)

    def reset(self):
        self.latest.clear()
        self._interview_requests.clear()
        self.finished.clear()
        # Keep terminal receipts for the work revoked by this restore.
        self.cancel_all()

    async def close(self):
        self.cancel_all()
        await asyncio.gather(*self.workers, return_exceptions=True)

    def start(self, p):
        kind = p.get("kind")
        require(isinstance(kind, str) and kind in self.learning.actions and "taskId" in p)
        key = task_id(p)
        if kind == "interview":
            signature = sha256(json.dumps(p, sort_keys=True).encode()).digest()
            if key in self._interview_requests:
                check(signature == self._interview_requests[key])
                # A reattached listener needs a notification to query task.status.
                # Reuse the original sequence number, including for a terminal event.
                self._notify(self.latest[key])
                return dict(instanceId=self.instance, taskId=key, accepted=True)
        check(key not in self.latest and not self.follow_ups.owns(key) and len(self.workers) < 8)
        if "preview" in p:
            require(kind == "answer.grade" and p["preview"] is True)
        options = {k: v for k, v in p.items() if k not in ("kind", "taskId", "preview")}
        job = self.learning.prompt(key, kind, options)
        task = Task(key, kind, job, previews="preview" in p)
        if kind == "interview":
            self._interview_requests[key] = signature
        if job.scope in self.active:
            self.revoke(self.active[job.scope])
        self.active[job.scope] = task
        self.event(task, "started")
        task.worker = asyncio.create_task(self.perform(task))
        self.workers.add(task.worker)
        task.worker.add_done_callback(self.workers.discard)
        return dict(instanceId=self.instance, taskId=key, accepted=True)

    async def perform(self, task):
        def progress(completed, total):
            if self.active.get(task.job.scope) is task:
                self.event(task, "progress", completed=completed, total=total)

        def preview(value):
            if self.active.get(task.job.scope) is task and not task.job.agent.run.cancelled:
                task.revision += 1
                self.notify(dict(instanceId=self.instance, taskId=task.key, kind=task.kind,
                                 type="preview", revision=task.revision, preview=value))

        try:
            if task.previews:
                result = await task.job.execute(progress, preview)
            else:
                result = await task.job.execute(progress)
            self.finish(task, "completed", **result)
        except asyncio.CancelledError:
            self.finish(task, "cancelled")
        except asyncio.TimeoutError:
            self.finish(task, "failed", code="model", reason="timeout")
        except ModelError as exc:
            detail = {"httpStatus": exc.status} if exc.status else {}
            reason = exc.reason if exc.reason in ("http", "timeout", "network", "budget") else "invalid"
            self.finish(task, "failed", code="model", reason=reason, **detail)
        except Failure as exc:
            detail = {-32602: "invalid", -32012: "timeout"}.get(exc.code)
            self.finish(task, "failed", code="state" if exc.code == -32004 else "model",
                        **({"reason": detail} if detail else {}))
        except Exception:
            self.finish(task, "failed", code="internal")
