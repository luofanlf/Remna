"""Remna/1 exchange. The transport never takes an arbitrary path."""
import gzip
from hashlib import sha256
import json
from uuid import uuid4

from .documents import validate_sources
from .errors import require
from .store import atomic_file, regular, TABLES, transaction, verify
from .schema import MIGRATIONS
from .scheduler import MODEL, parse_state

LIMIT = 256 * 1024 * 1024


def unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def capture(db):
    return {table: [dict(row) for row in db.execute(f"SELECT * FROM {table}")] for table in TABLES}


def write(path, data):
    body = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    require(len(body) <= LIMIT)
    with atomic_file(path) as file:
        with gzip.GzipFile(fileobj=file, mode="wb", filename="") as compressed:
            compressed.write(b"Remna/1\n" + sha256(body).hexdigest().encode() + b"\n")
            compressed.write(body)


def read(path):
    require(regular(path) <= LIMIT + 1024 * 1024)
    with gzip.open(path) as file:
        require(file.readline(9) == b"Remna/1\n")
        checksum = file.readline(66)
        body = file.read(LIMIT + 1)
    require(len(body) <= LIMIT and checksum == sha256(body).hexdigest().encode() + b"\n")
    data = json.loads(body.decode(), object_pairs_hook=unique_object)
    require(isinstance(data, dict) and set(data) == set(TABLES))
    return data


def replace(db, data):
    # These tables deliberately have no Remna/1 representation. Clear them
    # in the same transaction as the replacement, including failed restores.
    db.execute("DELETE FROM learning_sessions")
    db.execute("DELETE FROM interview_projects")
    for table in reversed(TABLES):
        db.execute(f"DELETE FROM {table}")
    for table in TABLES:
        columns = db.execute(f"PRAGMA table_info({table})").fetchall()
        names = {col["name"] for col in columns}
        rows = data[table]
        require(isinstance(rows, list))
        sql = f"INSERT INTO {table} VALUES ({','.join('?' for _ in columns)})"
        for row in rows:
            require(isinstance(row, dict) and row.keys() == names)
            values = []
            for col in columns:
                value = row[col["name"]]
                if value is None:
                    require(not col["notnull"] and not col["pk"])
                elif col["type"] == "INTEGER":
                    require(type(value) is int and abs(value) < 2**53)
                else:
                    require(isinstance(value, str))
                values.append(value)
            db.execute(sql, values)
    validate_contents(db)


def validate_contents(db):
    validate_sources(db)
    for row in db.execute("SELECT model,state,due_at FROM memory_states"):
        require(row["model"] == MODEL)
        parse_state(row["state"], row["due_at"])
    verify(db, len(MIGRATIONS))


class Backup:
    def __init__(self, store):
        self.db = store.db
        self.file = store.transfer / "library.remna"
        self.root = store.root

    def export(self, params):
        require(not params)
        with transaction(self.db, write=False):
            data = capture(self.db)
        write(self.file, data)
        return len(data["cards"])

    def restore(self, params):
        require(set(params) == {"confirm"} and params["confirm"] is True)
        data = read(self.file)
        with transaction(self.db):
            before = capture(self.db)
            replace(self.db, data)
            write(self.root / f"before-restore-{uuid4()}.remna", before)
        return len(data["cards"])
