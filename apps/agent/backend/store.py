"""SQLite ownership and migration for the isolated local backend."""
from contextlib import closing, contextmanager
import os
import sqlite3
import stat
from pathlib import Path
from tempfile import NamedTemporaryFile

from .errors import check, require
from .schema import MIGRATIONS

TABLES = ("decks", "cards", "memory_states", "review_logs", "practice_logs",
          "documents", "completed_sections", "drafts")
TABLE_COUNTS = (0, 2, 4, 5, 5, 6, 8)


@contextmanager
def transaction(db, write=True):
    db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        yield
        db.commit()
    except BaseException:
        db.rollback()
        raise


@contextmanager
def atomic_file(target):
    temp = NamedTemporaryFile(dir=target.parent, delete=False)
    try:
        with temp:
            yield temp
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, target)
    finally:
        if os.path.exists(temp.name):
            os.unlink(temp.name)


def regular(path):
    info = path.lstat()
    check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return info.st_size


def migrate(db, start, end=len(MIGRATIONS)):
    for index in range(start, end):
        # Individual DDL statements keep the outer transaction intact.
        for statement in MIGRATIONS[index].split(";"):
            if statement.strip():
                db.execute(statement)
        db.execute(f"PRAGMA user_version={index + 1}")


def verify(db, version):
    check(db.execute("PRAGMA user_version").fetchone()[0] == version)
    check(db.execute("PRAGMA integrity_check").fetchone()[0] == "ok")
    check(db.execute("PRAGMA foreign_key_check").fetchone() is None)
    query = "SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    with closing(sqlite3.connect(":memory:")) as reference:
        migrate(reference, 0, version)
        def schema(conn):
            return [(kind, name, "".join(sql.split()).lower()) for kind, name, sql in conn.execute(query)]
        check(schema(db) == schema(reference))


def snapshot(db, target, version):
    verify(db, version)
    counts = {}
    with atomic_file(target) as temp:
        with closing(sqlite3.connect(temp.name)) as copy:
            db.backup(copy)
            copy.execute("PRAGMA journal_mode=DELETE")
        with closing(sqlite3.connect(Path(temp.name).as_uri() + "?mode=ro", uri=True)) as copy:
            verify(copy, version)
            for table in TABLES[:TABLE_COUNTS[version]]:
                order = "1,2" if table == "completed_sections" else "1"
                sql = f"SELECT * FROM {table} ORDER BY {order}"
                rows = copy.execute(sql)
                counts[table] = 0
                for row in db.execute(sql):
                    check(tuple(row) == rows.fetchone())
                    counts[table] += 1
                check(rows.fetchone() is None)
    return {"version": version, "counts": counts}


class Store:
    def __init__(self, root):
        self.root = root
        path = root / "remna.sqlite"
        for suffix in ("", "-wal", "-shm", "-journal"):
            candidate = root / (path.name + suffix)
            if os.path.lexists(candidate):
                size = regular(candidate)
                check(path.exists() and (suffix or size > 0))
        self.db = db = sqlite3.connect(path, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            version = db.execute("PRAGMA user_version").fetchone()[0]
            check(0 <= version <= len(MIGRATIONS))
            if version < len(MIGRATIONS) and path.stat().st_size:
                snapshot(db, root / f"before-v{version}.sqlite", version)
            check(db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal")
            with transaction(db):
                migrate(db, version)
                verify(db, len(MIGRATIONS))
        except BaseException:
            db.close()
            raise

    def snapshot(self, params):
        require(not params)
        return snapshot(self.db, self.root / "snapshot.sqlite", len(MIGRATIONS))
