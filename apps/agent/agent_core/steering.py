"""Single-slot steering, owned by one run on the event loop."""
from dataclasses import dataclass
from typing import Optional


class Conflict(Exception):
    pass


@dataclass(frozen=True)
class Direction:
    revision: int
    active: str
    pending: Optional[str]
    next_step: Optional[int]


class Steering:
    def __init__(self, initial, first_step):
        self.state = Direction(0, initial, None, first_step)
        self._receipts = {}

    def update(self, operation, expected, value):
        # None withdraws a pending change. An empty string restores defaults.
        previous = self._receipts.get(operation)
        if previous:
            if previous[:2] != (expected, value):
                raise Conflict()
            return previous[2]
        state = self.state
        if (expected != state.revision or state.next_step is None or
                (value is None and state.pending is None) or len(self._receipts) >= 1024):
            raise Conflict()
        self.state = Direction(state.revision + 1, state.active, value, state.next_step)
        self._receipts[operation] = (expected, value, self.state)
        return self.state

    def freeze(self, step, following):
        state = self.state
        if step != state.next_step or step is None:
            raise Conflict()
        active = state.pending if state.pending is not None else state.active
        self.state = Direction(state.revision + 1, active, None, following)
        return active

    def close(self):
        self._receipts.clear()
        self.state = Direction(self.state.revision + 1, "", None, None)
