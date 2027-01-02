"""One private stdio connection, one desktop profile, one writer."""
import asyncio
import fcntl
import io
import json
import sqlite3
import os
from pathlib import Path
import sys
import uuid

from learning_agent.agent import LearningAgent
from learning_agent.history import Conflict
from learning_agent.workspace import Workspace

from .credentials import NativeChannel, Settings
from .operations import Operations
from .backup import Backup, unique_object
from .store import Store
from .sessions import SessionHistory
from .documents import Documents, consume
from .drafts import Drafts
from .library import Library
from .reviews import Reviews
from .learning import LearningServices
from .inputs import fields
from .tasks import Tasks
from .interviews import Interviews
from .interview_store import InterviewStore
from .errors import Failure, check, require

MAX_FRAME = 4 * 1024 * 1024


def invalid_number(value):
    raise ValueError


def encode(message):
    return json.dumps(message, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode("utf-8")


def response(request_id, **fields):
    return encode({"jsonrpc": "2.0", "id": request_id, **fields})


class Backend:
    def __init__(self, root, credentials_fd=None, notify=None, *, seed=None):
        self.notify = notify or (lambda event: None)
        self.tasks = None
        self.root = root
        self.seed = seed
        self.learning = None
        self.instance = str(uuid.uuid4())
        self.channel = NativeChannel(credentials_fd, self.instance) if credentials_fd is not None else None
        self.operations = Operations(Settings(self.channel))
        self.ready = False
        self.store = None
        self.stopping = False
        self.methods = {"health": self.health, "shutdown": self.shutdown}

    def select_workspace(self, params):
        fields(params, "directory")
        directory = params["directory"]
        require(isinstance(directory, str) and 0 < len(directory) <= 4096 and "\x00" not in directory)
        try:
            selected = Workspace(Path(directory), self.root)
        except (ValueError, OSError, RuntimeError):
            raise Failure(-32004, "Directory unavailable") from None
        self.interviews.detach()
        self.learning.bind_workspace(selected)
        return {"id": selected.id, "name": selected.cwd.name or "/"}

    def release_workspace(self, params):
        fields(params, "id")
        require(isinstance(params["id"], str))
        current = self.learning.workspace
        if current and current.id == params["id"]:
            self.interviews.detach()
            self.learning.bind_workspace(None)

    def health(self, params):
        require(not params)
        return {"instanceId": self.instance, "status": "ready"}

    def shutdown(self, params):
        require(not params)
        self.stopping = True

    def initialize(self, params):
        check(not self.ready)
        require(params == {"version": 2} and type(params["version"]) is int)
        try:
            self.store = Store(self.root, seed=self.seed)
        except sqlite3.OperationalError as exc:
            if "locked" in str(exc):
                raise Failure(-32021, "Library in use") from None
            raise
        backup = Backup(self.store)
        self.methods.update({"storage.snapshot": self.store.snapshot,
                             "backup.export": backup.export, "backup.restore": backup.restore})
        self.methods.update(Library(self.store.db).methods())
        self.reviews = Reviews(self.store.db)
        self.methods.update({"review.preview": self.reviews.preview,
                             "review.confirm": self.reviews.confirm,
                             "practice.record": self.reviews.practice})
        self.documents = documents = Documents(self.store)
        drafts = Drafts(self.store.db)
        self.methods.update({"document.import": documents.import_source, "document.list": documents.list,
                             "document.get": documents.get, "draft.list": drafts.list,
                             "draft.accept": drafts.accept, "card.citation": drafts.citation})
        self.methods.update({"draft.receipt": drafts.receipt, "study.receipt": self.reviews.receipt})
        self.methods.update(self.operations.methods())
        services = LearningServices(self.store.db, drafts, self.operations.settings)
        self.learning = LearningAgent(services, SessionHistory(self.store.db))
        interviews = InterviewStore(self.store.db)
        self.tasks = Tasks(self.learning, self.instance, self.notify, interviews)
        self.interviews = Interviews(self.learning, self.tasks, interviews)
        self.methods.update(self.interviews.methods())
        self.methods.update(self.tasks.methods())
        self.methods.update({"workspace.select": self.select_workspace, "workspace.release": self.release_workspace})
        self.ready = True
        return {**self.health({}), "version": 2, "maxFrame": MAX_FRAME,
                "methods": sorted(self.methods), "gradePreview": True}

    async def dispatch(self, method, params):
        if method == "initialize":
            return self.initialize(params)
        check(self.ready and params.pop("instanceId", None) == self.instance)
        if method not in self.methods:
            raise Failure(-32601, "Method not found")
        if method == "backup.restore":
            check(not self.documents.importing)
        if method in ("draft.accept", "draft.check") and set(params) == {"token"}:
            raw = consume(self.store.transfer, params["token"])
            params = json.loads(raw.decode(), object_pairs_hook=unique_object, parse_constant=invalid_number)
        try:
            result = self.methods[method](params)
            if asyncio.iscoroutine(result):
                result = await result
        except (Conflict, PermissionError):
            raise Failure(-32004, "State conflict") from None
        if method == "backup.restore":
            self.interviews.detach()
            self.learning.sessions.reset()
            self.learning.bind_workspace(None)
            self.tasks.reset()
            self.operations.reset()
            self.reviews.pending.clear()
        elif method == "settings.save" and params["kind"] == "text":
            self.interviews.detach()
            self.learning.sessions.revoke()
            self.tasks.cancel_all()
        elif method == "deck.delete":
            self.interviews.deck_deleted(params["id"])
        return result

    async def handle(self, frame):
        request_id = None
        try:
            try:
                data = json.loads(frame.decode("utf-8"), object_pairs_hook=unique_object,
                                  parse_constant=invalid_number)
            except (ValueError, RecursionError):
                raise Failure(-32700, "Parse error")
            if (not isinstance(data, dict) or set(data) != {"jsonrpc", "id", "method", "params"}
                    or data["jsonrpc"] != "2.0" or not isinstance(data["method"], str)
                    or not isinstance(data["params"], dict) or not isinstance(data["id"], str)
                    or not 1 <= len(data["id"]) <= 128):
                raise Failure(-32600, "Invalid request")
            # Reject escaped lone surrogates before they reach SQLite or a response.
            encode(data)
            request_id = data["id"]
            reply = response(request_id, result=await self.dispatch(data["method"], data["params"]))
            if len(reply) > MAX_FRAME:
                raise Failure(-32005, "Result too large")
            return reply
        except Failure as exc:
            error = {"code": exc.code, "message": str(exc)}
        except (ValueError, RecursionError, OverflowError):
            error = {"code": -32602, "message": "Invalid parameters"}
        except sqlite3.IntegrityError:
            error = {"code": -32004, "message": "State conflict"}
        except (sqlite3.Error, OSError, EOFError):
            error = {"code": -32006, "message": "Storage failure"}
        except Exception:
            error = {"code": -32603, "message": "Internal error"}
        return response(request_id, error=error)


async def serve(workspace, credentials_fd, seed):
    def write(data):
        sys.stdout.buffer.write(data + b"\n")
        sys.stdout.buffer.flush()

    def notify(event):
        if not app.stopping:
            write(encode({"jsonrpc": "2.0", "method": "task.event", "params": event}))

    app = Backend(workspace, credentials_fd, notify, seed=seed)
    source = sys.stdin.buffer
    if isinstance(source, io.RawIOBase):
        source = io.BufferedReader(source)
    pending = set()

    async def respond(frame):
        write(await app.handle(frame))

    try:
        while not app.stopping:
            frame = await asyncio.to_thread(source.readline, MAX_FRAME + 1)
            if not frame or not frame.endswith(b"\n"):
                break
            if len(pending) >= 64:
                break
            job = asyncio.create_task(respond(frame))
            pending.add(job)
            job.add_done_callback(pending.discard)
            # Dispatch control commands (notably shutdown) before blocking on stdin again.
            await asyncio.sleep(0)
    finally:
        app.stopping = True
        if app.learning:
            app.learning.sessions.reset()
            app.learning.bind_workspace(None)
        app.operations.reset()
        if app.tasks:
            await app.tasks.close()
        for job in pending:
            job.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        if app.channel:
            app.channel.close()
        if app.store:
            app.store.db.close()


def run(directory, credentials_fd=None, *, seed=None):
    root = Path(directory)
    if not root.is_absolute() or not root.is_dir():
        raise ValueError
    if root.is_symlink():
        raise ValueError
    workspace = root.resolve(strict=True)
    fd = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        asyncio.run(serve(workspace, credentials_fd, seed))
    finally:
        os.close(fd)
