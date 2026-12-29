"""One private stdio connection, one isolated data directory, one writer."""
import fcntl
import io
import json
import sqlite3
import os
from pathlib import Path
import sys
import uuid

from .backup import Backup, unique_object
from .store import Store
from .documents import Documents
from .drafts import Drafts
from .library import Library
from .reviews import Reviews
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
    def __init__(self, root):
        self.root = root
        self.instance = str(uuid.uuid4())
        self.ready = False
        self.store = None
        self.stopping = False
        self.methods = {"health": self.health, "shutdown": self.shutdown}

    def health(self, params):
        require(not params)
        return {"instanceId": self.instance, "status": "ready"}

    def shutdown(self, params):
        require(not params)
        self.stopping = True

    def initialize(self, params):
        check(not self.ready)
        require(params == {"version": 2} and type(params["version"]) is int)
        self.store = Store(self.root)
        backup = Backup(self.store)
        self.methods.update({"storage.snapshot": self.store.snapshot,
                             "backup.export": backup.export, "backup.restore": backup.restore})
        self.methods.update(Library(self.store.db).methods())
        self.reviews = Reviews(self.store.db)
        self.methods.update({"review.preview": self.reviews.preview,
                             "review.confirm": self.reviews.confirm,
                             "practice.record": self.reviews.practice})
        documents = Documents(self.store)
        drafts = Drafts(self.store.db)
        self.methods.update({"document.import": documents.add, "document.list": documents.list,
                             "document.get": documents.get, "draft.list": drafts.list,
                             "draft.accept": drafts.accept, "card.citation": drafts.citation})
        self.ready = True
        return {**self.health({}), "version": 2, "maxFrame": MAX_FRAME,
                "methods": sorted(self.methods)}

    def dispatch(self, method, params):
        if method == "initialize":
            return self.initialize(params)
        check(self.ready and params.pop("instanceId", None) == self.instance)
        if method not in self.methods:
            raise Failure(-32601, "Method not found")
        result = self.methods[method](params)
        if method == "backup.restore":
            self.reviews.pending.clear()
        return result

    def handle(self, frame):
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
            reply = response(request_id, result=self.dispatch(data["method"], data["params"]))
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


def run(directory):
    root = Path(directory)
    if not root.is_absolute() or not root.is_dir():
        raise ValueError
    # Never open the M7 database, even when pointed at a desktop profile.
    workspace = root.resolve() / "migration-v2"
    workspace.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    app = None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        app = Backend(workspace)
        # Frozen builds can expose unbuffered FileIO. Avoid one syscall per byte.
        source = sys.stdin.buffer
        if isinstance(source, io.RawIOBase):
            source = io.BufferedReader(source)
        while not app.stopping:
            frame = source.readline(MAX_FRAME + 1)
            if not frame or not frame.endswith(b"\n"):
                break
            sys.stdout.buffer.write(app.handle(frame) + b"\n")
            sys.stdout.buffer.flush()
    finally:
        if app and app.store:
            app.store.db.close()
        os.close(fd)
