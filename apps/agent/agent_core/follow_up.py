"""One optional successor per running job. Only a successful close can release it."""
from uuid import uuid4

from .steering import Conflict


class FollowUp:
    def __init__(self):
        self.revision = 0
        self.child = None
        self.closed = False
        self.receipts = {}

    def update(self, operation, expected, enabled):
        previous = self.receipts.get(operation)
        if previous:
            if previous[:2] != (expected, enabled):
                raise Conflict()
            return previous[2]
        if self.closed or expected != self.revision or len(self.receipts) >= 128:
            raise Conflict()
        if enabled and not self.child:
            self.child = str(uuid4())
            self.revision += 1
        elif not enabled:
            if not self.child:
                raise Conflict()
            self.child = None
            self.revision += 1
        result = self.revision, self.child
        self.receipts[operation] = (expected, enabled, result)
        return result

    def close(self, success):
        if self.closed:
            return None
        self.closed = True
        self.receipts.clear()
        return self.child if success else None
