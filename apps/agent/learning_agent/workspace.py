"""A revocable directory for one session. Never change the process cwd."""
from contextlib import contextmanager
import os
from pathlib import Path
from threading import Event
from uuid import uuid4


class Workspace:
    def __init__(self, directory: Path, private: Path):
        if not directory.is_absolute() or directory.is_symlink():
            raise ValueError
        self.cwd = directory.resolve(strict=True)
        self._private = private.resolve(strict=True)
        if self.cwd == self._private or self._private in self.cwd.parents:
            raise ValueError
        self.id = str(uuid4())
        self._revoked = Event()
        with self._open() as fd:
            self._identity = os.fstat(fd)

    def revoke(self):
        self._revoked.set()

    def check(self):
        if self._revoked.is_set():
            raise PermissionError

    @contextmanager
    def _open(self):
        fd = os.open(self.cwd, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            yield fd
        finally:
            os.close(fd)

    @contextmanager
    def open_root(self):
        self.check()
        with self._open() as fd:
            if not os.path.samestat(self._identity, os.fstat(fd)):
                raise PermissionError
            yield fd
            self.check()
