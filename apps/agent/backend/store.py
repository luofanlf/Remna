"""SQLite ownership and migration for the local backend."""
from contextlib import closing, contextmanager
import os
import shutil
import sqlite3
import stat
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from uuid import uuid4

from .errors import Failure, check, require
from .schema import MIGRATIONS

TABLES = ("decks", "cards", "memory_states", "review_logs", "practice_logs",
          "documents", "completed_sections", "drafts")
LOCAL_TABLES = ("learning_sessions", "session_messages", "session_receipts",
                "interviews", "interview_reports", "interview_batches", "interview_drafts",
                "interview_summaries", "interview_projects", "interview_session_projects")
TABLE_COUNTS = (0, 2, 4, 5, 5, 6, 8, 11, 15, 16, 18)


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


def compare(db, copy, version):
    counts = {}
    for table in (TABLES + LOCAL_TABLES)[:TABLE_COUNTS[version]]:
        order = "1,2" if table in ("completed_sections", "session_messages", "session_receipts") else "1"
        sql = f"SELECT * FROM {table} ORDER BY {order}"
        rows = copy.execute(sql)
        counts[table] = 0
        for row in db.execute(sql):
            other = rows.fetchone()
            check(other is not None and tuple(row) == tuple(other))
            counts[table] += 1
        check(rows.fetchone() is None)
    return counts


def snapshot(db, target, version):
    verify(db, version)
    with atomic_file(target) as temp:
        with closing(sqlite3.connect(temp.name)) as copy:
            db.backup(copy)
            copy.execute("PRAGMA journal_mode=DELETE")
        with closing(sqlite3.connect(Path(temp.name).as_uri() + "?mode=ro", uri=True)) as copy:
            verify(copy, version)
            counts = compare(db, copy, version)
    return {"version": version, "counts": counts}


def connect(path, mode):
    db = sqlite3.connect(path.as_uri() + "?mode=" + mode, uri=True,
                         timeout=1, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    return db


def handoff(path):
    # The profile lock excludes other backends. SQLite must also exclude older
    # clients that don't know about that lock, including WAL readers.
    from .backup import validate_contents
    root = path.parent
    with closing(connect(path, "rw")) as db:
        db.execute("PRAGMA locking_mode=EXCLUSIVE")
        db.execute("BEGIN EXCLUSIVE")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        db.commit()  # EXCLUSIVE mode keeps the file locked across the backup.
        check(1 <= version <= len(MIGRATIONS))
        size = db.execute("PRAGMA page_count").fetchone()[0] * db.execute("PRAGMA page_size").fetchone()[0]
        if shutil.disk_usage(root).free < 3 * size:
            raise Failure(-32020, "Insufficient space for migration")
        recovery = root / f"before-v{version}.sqlite"
        if os.path.lexists(recovery):
            recovery = root / f"before-v{version}-{uuid4()}.sqlite"
        snapshot(db, recovery, version)
        with TemporaryDirectory(dir=root) as folder:
            trial = Path(folder) / "trial.sqlite"
            shutil.copyfile(recovery, trial)
            with closing(connect(trial, "rw")) as copy:
                with transaction(copy):
                    migrate(copy, version)
                    validate_contents(copy)
                check(db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal")
                with transaction(db):
                    migrate(db, version)
                    validate_contents(db)
                    compare(db, copy, len(MIGRATIONS))


class Store:
    def __init__(self, root, *, seed=None):
        self.root = root
        path = root / "remna.sqlite"
        marker = root / "backend-v2.ready"
        ready = os.path.lexists(marker)
        if ready:
            check(regular(marker) == 2 and marker.read_bytes() == b"2\n")
        for suffix in ("", "-wal", "-shm", "-journal"):
            candidate = root / (path.name + suffix)
            if os.path.lexists(candidate):
                size = regular(candidate)
                check(path.exists() and (suffix or size > 0))
        fresh = not path.exists()
        if fresh:
            check(not ready and not any(root.glob("before-*.sqlite"))
                  and not any(root.glob("before-restore-*.remna"))
                  and not any(os.path.lexists(root / name) for name in
                              ("text-model.json", "speech-model.json", "snapshot.sqlite")))
        self.transfer = root / ".remna-transfer"
        self.transfer.mkdir(mode=0o700, exist_ok=True)
        mode = self.transfer.lstat().st_mode
        check(stat.S_ISDIR(mode) and not mode & 0o077)
        if fresh:
            with atomic_file(path) as temp:
                with closing(connect(Path(temp.name), "rw")) as db:
                    with transaction(db):
                        migrate(db, 0)
                        verify(db, len(MIGRATIONS))
                    # Library writes own their transactions. Publish only the complete database.
                    if seed is not None:
                        seed(db)
        else:
            # backend-v2.ready identifies the runtime, not the current SQLite schema.
            upgrade = not ready
            if ready:
                with closing(connect(path, "rw")) as current:
                    version = current.execute("PRAGMA user_version").fetchone()[0]
                    check(6 <= version <= len(MIGRATIONS))
                    upgrade = version < len(MIGRATIONS)
            if upgrade:
                handoff(path)
        self.db = db = connect(path, "rw")
        try:
            verify(db, len(MIGRATIONS))
            check(db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal")
            if not ready:
                with atomic_file(marker) as temp:
                    temp.write(b"2\n")
        except BaseException:
            db.close()
            raise

    def snapshot(self, params):
        require(not params)
        return snapshot(self.db, self.root / "snapshot.sqlite", len(MIGRATIONS))
