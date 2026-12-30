"""Business task lifecycle. Only this layer can turn model output into pending drafts."""
import asyncio
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Optional
from uuid import UUID

from ai import ModelError, Usage

from . import core
from .documents import source
from .errors import Failure, check, require
from .inputs import fields, identifier, new_id, reference, size, text


def task_id(params):
    key = params["taskId"]
    require(isinstance(key, str) and str(UUID(key)) == key)
    return key


@dataclass
class Task:
    key: str
    kind: str
    seq: int = 0
    worker: object = None
    call_id: str = ""
    version: str = ""
    usage_log: list[Optional[Usage]] = field(default_factory=list)


class Tasks:
    def __init__(self, db, drafts, settings, instance, notify):
        self.db = db
        self.drafts = drafts
        self.settings = settings
        self.instance = instance
        self.notify = notify
        self.active = {}
        self.finished = OrderedDict()
        self.latest = {}
        self.workers = set()

    def methods(self):
        return {"task.start": self.start, "task.status": self.status, "task.cancel": self.cancel}

    def event(self, task, phase, **data):
        task.seq += 1
        event = dict(instanceId=self.instance, taskId=task.key, kind=task.kind,
                     seq=task.seq, type=phase, **data)
        self.latest[task.key] = event
        # The start acknowledgement is written before the first notification.
        public = {k: v for k, v in event.items() if k != "feedback"}
        asyncio.get_running_loop().call_soon(self.notify, public)

    def finish(self, task, phase, **data):
        if self.active.get(task.kind) is not task:
            return
        del self.active[task.kind]
        self.event(task, phase, **data)
        self.finished[task.key] = None
        if len(self.finished) > 64:
            oldest, _ = self.finished.popitem(last=False)
            self.latest.pop(oldest, None)

    def status(self, p):
        fields(p, "taskId")
        key = task_id(p)
        check(key in self.latest)
        return self.latest[key]

    def revoke(self, task):
        self.finish(task, "cancelled")
        task.worker.cancel()

    def cancel(self, p):
        fields(p, "taskId")
        key = task_id(p)
        for task in list(self.active.values()):
            if task.key == key:
                self.revoke(task)

    def cancel_all(self):
        for task in list(self.active.values()):
            self.revoke(task)

    def reset(self):
        self.latest.clear()
        self.finished.clear()
        # Keep terminal receipts for the work revoked by this restore.
        self.cancel_all()

    async def close(self):
        self.cancel_all()
        await asyncio.gather(*self.workers, return_exceptions=True)

    def card(self, ref):
        row = self.db.execute("SELECT front,back FROM cards WHERE id=? AND revision=?", ref).fetchone()
        check(row)
        return dict(row)

    def preferred(self, key):
        if key == "":
            return ""
        row = self.db.execute("SELECT name FROM decks WHERE id=?", (identifier(key),)).fetchone()
        check(row)
        return row[0]

    def start(self, p):
        kind = p.get("kind")
        require(kind in ("answer.grade", "cards.generate"))
        if kind == "answer.grade":
            fields(p, "taskId kind card response")
            fields(p["card"], "id revision")
            ref = reference(p["card"])
            args = ref, {**self.card(ref), "response": text(p["response"], 20000)}
            action = self.grade
        else:
            fields(p, "taskId kind documentId preferred instruction")
            require(isinstance(p["instruction"], str) and size(p["instruction"]) <= 500)
            key = p["documentId"]
            sections = source(self.db, key)["sections"]
            start = self.drafts.completed(key)
            check(start <= len(sections))
            name = self.preferred(p["preferred"])
            decks = tuple(row[0] for row in self.db.execute(
                "SELECT name FROM decks ORDER BY created_at,rowid LIMIT 60"))
            fronts = tuple(row[0] for row in self.db.execute("SELECT front FROM cards ORDER BY created_at,rowid"))
            args = p, sections, start, name, decks, fronts
            action = self.generate
        task = Task(task_id(p), kind)
        check(task.key not in self.latest and len(self.workers) < 8)
        if kind in self.active:
            self.revoke(self.active[kind])
        self.active[kind] = task
        self.event(task, "started")
        task.worker = asyncio.create_task(self.perform(task, action, args))
        self.workers.add(task.worker)
        task.worker.add_done_callback(self.workers.discard)
        return dict(instanceId=self.instance, taskId=task.key, accepted=True)

    def guard(self, task):
        if self.active.get(task.kind) is not task:
            raise asyncio.CancelledError

    async def perform(self, task, action, args):
        try:
            result = await action(task, *args)
            self.guard(task)
            self.finish(task, "completed", **result)
        except asyncio.CancelledError:
            self.finish(task, "cancelled")
        except asyncio.TimeoutError:
            self.finish(task, "failed", code="model", reason="timeout")
        except ModelError as exc:
            detail = {"httpStatus": exc.status} if exc.status else {}
            reason = exc.reason if exc.reason in ("http", "timeout", "network") else "invalid"
            self.finish(task, "failed", code="model", reason=reason, **detail)
        except Failure as exc:
            detail = {-32602: "invalid", -32012: "timeout"}.get(exc.code)
            self.finish(task, "failed", code="state" if exc.code == -32004 else "model",
                        **({"reason": detail} if detail else {}))
        except Exception:
            self.finish(task, "failed", code="internal")

    async def call(self, task, skill, data, tools=None):
        task.call_id = call_id = new_id()

        async def complete(request):
            self.guard(task)
            check(task.call_id == call_id)
            if not task.version:
                task.version = (await self.settings.stored("text"))["version"]
            client = await self.settings.text_client("chat", version=task.version, usage_log=task.usage_log)
            self.guard(task)
            reply = await client.complete(request)
            self.guard(task)
            check(task.version == (await self.settings.stored("text"))["version"])
            self.guard(task)
            check(task.call_id == call_id)
            return reply

        try:
            return await asyncio.wait_for(core.run(skill, data, complete, tools), skill.seconds)
        finally:
            task.call_id = ""

    async def grade(self, task, ref, data):
        result = await self.call(task, core.GRADE_ANSWER, data)
        self.guard(task)
        self.card(ref)
        return {"feedback": result}

    async def generate(self, task, params, sections, start, name, decks, fronts):
        for index in range(start, len(sections)):
            self.guard(task)
            check(self.preferred(params["preferred"]) == name)
            section = sections[index]
            data = {"preferred": name, "request": params["instruction"], "section": section}
            tools = core.SectionTools(section, decks, fronts)
            cards = await self.call(task, core.GENERATE_CARDS, data, tools)
            self.guard(task)
            check(self.preferred(params["preferred"]) == name)
            self.drafts.save(params["documentId"], index, cards, preferred=name)
            self.event(task, "progress", completed=index + 1, total=len(sections))
        return {}
