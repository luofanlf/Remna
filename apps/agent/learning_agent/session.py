"""One explicit conversation shared by independent, short-lived Agent runs."""
from dataclasses import dataclass, replace
from hashlib import sha256
import time
from typing import Callable, Optional
from uuid import uuid4

from agent_core import Policy
from agent_core.tools import allow, serialize
from ai import ModelResponse, TextMessage, ToolResult
from ai.codec import encode
from .workspace import Workspace
from .history import Conflict, Entry, Head, MemoryHistory, Receipt, project


@dataclass(frozen=True)
class Operation:
    id: str
    expected_revision: int


@dataclass(frozen=True)
class SessionInput:
    session_id: str
    operation: Operation
    text: str


@dataclass(frozen=True)
class SessionSkill:
    """Trusted application policy, never decoded from a desktop request."""
    purpose: str
    system: str
    tools: tuple = ()
    rounds: int = 5
    seconds: float = 90
    budget: int = 32000
    context_window: Optional[int] = None
    output_reserve: int = 2048
    tool_reserve: int = 2048
    authorize: Callable = lambda: None
    before_tool_call: Callable = allow
    after_tool_call: Callable = serialize
    validate: Callable = allow


@dataclass(frozen=True)
class Grant:
    service: str
    workspace: Optional[Workspace]


class Sessions:
    def __init__(self, history=None):
        self.history = history if history is not None else MemoryHistory()
        self._open = {}

    def create(self, purpose, service, workspace=None):
        if not purpose or not service:
            raise ValueError()
        scope = workspace.fingerprint() if workspace else None
        head = Head(str(uuid4()), purpose, service, scope)
        self.history.create(head)
        session = self.open(head.id)
        session.grant = Grant(service, workspace)
        return session

    def open(self, key):
        head = self.history.head(key)
        if key not in self._open:
            self._open[key] = LearningSession(self, head)
        return self._open[key]

    def list(self):
        return self.history.list_heads()

    def revoke(self, workspace=None):
        for session in self._open.values():
            if workspace is None or (session.grant and session.grant.workspace is workspace):
                session.revoke()

    def reset(self):
        self.revoke()
        self._open.clear()


class LearningSession:
    def __init__(self, sessions, head):
        self._sessions = sessions
        self._history = sessions.history
        self.head = head
        self.grant = None
        self._active = None
        self.context_start = None
        self.truncated = False

    def page(self, after=0, limit=50):
        if not 1 <= limit <= 200 or after < 0:
            raise ValueError()
        self._history.head(self.head.id)
        # Look past a page boundary before declaring the last batch incomplete.
        rows = self._history.page(self.head.id, after, limit)
        for index, row in enumerate(rows):
            if isinstance(row.message, ModelResponse) and row.message.tool_calls:
                calls = row.message.tool_calls
                results = rows[index+1:index+1+len(calls)]
                if len(results) < len(calls):
                    results = self._history.page(self.head.id, row.seq, len(calls))
                if len(results) != len(calls) or any(
                        item.call_id != row.call_id or not isinstance(item.message, ToolResult)
                        or item.message.call_id != call.id for call, item in zip(calls, results)):
                    rows[index] = replace(row, incomplete=True)
        return rows

    def receipt(self, operation_id):
        self._history.head(self.head.id)
        return self._history.receipt(self.head.id, operation_id)

    def _operation(self, op, *values):
        if not op.id or type(op.expected_revision) is not int:
            raise ValueError()
        signature = sha256(encode([op.expected_revision, *values]).encode()).hexdigest()
        prior = self.receipt(op.id)
        if prior:
            if signature != prior.signature:
                raise Conflict()
            return prior, True
        if self.head.revision != op.expected_revision or self.head.status == "ended":
            raise Conflict()
        return Receipt(op.id, signature, self.head.revision + 1), False

    def _commit(self, receipt=None, entry=None, **changes):
        updated = replace(self.head, revision=self.head.revision + 1, **changes)
        self._history.commit(self.head, updated, entry, receipt)
        self.head = updated

    def revoke(self):
        self.grant = None
        if self._active:
            self._active.abort()

    def pause(self, op):
        return self._stop(op, "paused")

    def end(self, op):
        return self._stop(op, "ended")

    def _stop(self, op, status):
        receipt, repeated = self._operation(op, status)
        if not repeated:
            if self.head.status == status:
                raise Conflict()
            self.revoke()
            self._commit(receipt, status=status)
        return receipt

    def delete(self, op):
        if not op.id or op.expected_revision != self.head.revision or self.receipt(op.id):
            raise Conflict()
        self.revoke()
        self._history.commit(self.head, None)
        self._sessions._open.pop(self.head.id, None)

    def resume(self, op, service, workspace=None, *, share_history=False):
        scope = workspace.fingerprint() if workspace else None
        receipt, repeated = self._operation(op, "resume", service, scope, share_history)
        if repeated:
            return receipt  # A replay cannot mint new authorization.
        if self._active or self.head.workspace != scope or not service:
            raise Conflict()
        if service != self.head.service and share_history is not True:
            raise PermissionError()
        self._commit(receipt, status="active", service=service)
        self.grant = Grant(service, workspace)
        return receipt

    def check(self, skill, grant):
        if (not grant or self.grant is not grant or self.head.status != "active"
                or self.head.purpose != skill.purpose or self.head.service != grant.service):
            raise PermissionError()
        if grant.workspace and grant.workspace.fingerprint() != self.head.workspace:
            raise PermissionError()
        skill.authorize()

    async def prompt(self, agent, skill, value, grant, tools):
        self.check(skill, grant)
        if not isinstance(value.text, str) or not value.text.strip():
            raise ValueError()
        receipt, repeated = self._operation(value.operation, "prompt", skill.purpose, value.text)
        if repeated:
            if receipt.result_seq is None:
                raise Conflict()  # Already submitted; never replay a failed or pending operation.
            return self.page(receipt.result_seq - 1, 1)[0].message
        if self._active:
            raise Conflict()
        call_id = str(uuid4())
        user = TextMessage("user", value.text)
        system = TextMessage("system", skill.system)
        definitions = tuple(tool.definition for tool in tools)
        terminal = {tool.definition.name for tool in tools if tool.terminal}
        terminal_seq = None
        sources = set()
        budget = skill.budget
        if skill.context_window is not None:
            reserved = skill.output_reserve + (skill.tool_reserve if tools else 0)
            budget = min(budget, skill.context_window * 9 // 10 - reserved)

        def guard():
            agent.run.check()
            self.check(skill, grant)
            for tool in tools:
                if tool.authorize:
                    tool.authorize()

        def entry(message):
            return Entry(self.head.revision + 1, str(uuid4()), time.time_ns() // 1000000,
                         agent.run.id, call_id, message, tuple(sorted(sources)))

        def select(current):
            guard()
            # Freeze the old prefix. The loop already has every new message.
            previous = self._history.recent(self.head.id, receipt.revision)
            messages, start, trimmed, required = project(previous, current, definitions, budget)
            sources.update(required)
            self.context_start = start or receipt.revision
            self.truncated = trimmed
            return messages

        def record(message):
            nonlocal terminal_seq
            guard()
            result_seq = None
            if isinstance(message, ModelResponse):
                sources.update(call.name for call in message.tool_calls)
                if not message.tool_calls:
                    skill.validate(message)
                    result_seq = self.head.revision + 1
                elif message.tool_calls[0].name in terminal:
                    # Exclusive terminal tools must pass validation before execution.
                    skill.validate(message)
                    terminal_seq = self.head.revision + 1
            elif terminal_seq is not None:
                # Only the paired return completes a terminal operation.
                result_seq = terminal_seq
            guard()
            completed = replace(receipt, result_seq=result_seq) if result_seq else None
            self._commit(completed, entry(message))

        self._active = agent
        try:
            guard()
            self._commit(receipt, entry(user))
            policy = Policy(skill.rounds, skill.seconds, budget, transform_context=select,
                            before_tool_call=skill.before_tool_call, after_tool_call=skill.after_tool_call,
                            record=record)
            reply = await agent.prompt((system, user), policy, tools, call_id=call_id)
            guard()
            return reply
        finally:
            self._active = None
