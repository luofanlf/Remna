"""Ordered application messages. No provider format or executable capabilities."""
from copy import deepcopy
from dataclasses import asdict, dataclass, replace
from typing import Optional

from ai import Message, ModelError, ModelResponse, TextMessage, ToolResult
from ai.codec import encode


class Conflict(Exception):
    """An operation no longer applies to this session."""


@dataclass(frozen=True)
class Head:
    id: str
    purpose: str
    service: str
    workspace: Optional[str]
    revision: int = 0
    status: str = "active"


@dataclass(frozen=True)
class Entry:
    seq: int
    id: str
    created_at: int
    run_id: str
    call_id: str
    message: Message
    sources: tuple[str, ...] = ()
    incomplete: bool = False  # Derived for local readback, never used as authorization.


@dataclass(frozen=True)
class Receipt:
    id: str
    signature: str
    revision: int
    result_seq: Optional[int] = None


class MemoryHistory:
    """The same compare-and-append contract as the durable store."""

    def __init__(self):
        self.heads = {}
        self.entries = {}
        self.receipts = {}

    def create(self, head):
        if head.id in self.heads:
            raise Conflict()
        self.heads[head.id] = head
        self.entries[head.id] = []
        self.receipts[head.id] = {}

    def head(self, key):
        if key not in self.heads:
            raise Conflict()
        return self.heads[key]

    def list_heads(self):
        return list(self.heads.values())

    def receipt(self, key, operation):
        return self.receipts[key].get(operation)

    def page(self, key, after, limit):
        return deepcopy([row for row in self.entries[key] if row.seq > after][:limit])

    def recent(self, key, before):
        for row in reversed(self.entries[key]):
            if row.seq < before:
                yield deepcopy(row)

    def commit(self, previous, head, entry=None, receipt=None, *, effect=None, create=False):
        key = previous.id
        if create:
            self.create(previous)
        if self.head(key) != previous:
            raise Conflict()
        if head is None:
            del self.heads[key], self.entries[key], self.receipts[key]
            return
        if effect:
            effect(head, entry)
        if entry:
            self.entries[key].append(deepcopy(entry))
        if receipt:
            self.receipts[key][receipt.id] = receipt
        self.heads[key] = head


def _complete(messages):
    """A crash may leave the last assistant batch with only some results."""
    index = 0
    while index < len(messages):
        item = messages[index]
        if isinstance(item, ToolResult):
            raise Conflict()
        if isinstance(item, ModelResponse) and item.tool_calls:
            for offset, call in enumerate(item.tool_calls, 1):
                if index + offset >= len(messages):
                    return messages[:index]
                result = messages[index + offset]
                if not isinstance(result, ToolResult) or result.call_id != call.id:
                    raise Conflict()
            index += len(item.tool_calls)
        index += 1
    return messages


def unique_ids(messages):
    # Tool ids are only unique within an Agent.prompt. Rewrite both sides of
    # collisions on this request copy, never the session or the execution queue.
    used = set()
    aliases = {}
    for item in messages:
        if isinstance(item, ModelResponse) and item.tool_calls:
            calls = []
            for call in item.tool_calls:
                alias = call.id
                if alias in used:
                    alias = "history_" + str(len(used))
                    while alias in used:
                        alias += "_"
                aliases[call.id] = alias
                used.add(alias)
                calls.append(replace(call, id=alias))
            yield replace(item, tool_calls=tuple(calls))
        elif isinstance(item, ToolResult):
            yield replace(item, call_id=aliases.pop(item.call_id))
        else:
            yield item


def message_cost(item):
    # Conservative UTF-8 estimate including JSON escaping, role and protocol
    # overhead. The model adapter independently checks its actual wire encoding.
    return 96 + len(encode(asdict(item)).encode())


def project(recent, current, tools, budget):
    """Keep a suffix of whole prompts, bounded even when the log is large."""
    remaining = budget - sum(map(message_cost, current)) - sum(map(message_cost, tools))
    if remaining < 0:
        raise ModelError()
    selected = []
    start = None
    truncated = False
    allowed = {tool.name for tool in tools}
    sources = set()
    turn = []
    for entry in recent:
        turn.append(entry)
        if isinstance(entry.message, TextMessage):
            ordered = turn[::-1]
            messages = _complete([row.message for row in ordered])
            # An answer can depend on a tool used several prompts ago, even
            # when it didn't call that tool again. Drop dependent turns too.
            required = {name for row in ordered[:len(messages)] for name in row.sources}
            if not required <= allowed:
                truncated = True
                break
            remaining -= sum(map(message_cost, messages))
            if remaining < 0:
                truncated = True
                break
            sources.update(required)
            start = entry.seq
            selected.extend(reversed(messages))
            turn = []
    system, *new = current
    return tuple(unique_ids([system, *reversed(selected), *new])), start, truncated, sources
