"""A run spans sequential prompts. Only immutable metadata is published to observers."""
import asyncio
from collections import deque
from copy import deepcopy
from dataclasses import dataclass, field, replace
from inspect import isawaitable
from typing import Callable, Optional
from uuid import uuid4

from ai import Complete, ModelError, ModelRequest, ModelResponse, TextDelta, TextMessage, ToolResult, Usage
from .tools import allow, ensure, prepare, serialize


@dataclass
class AgentRun:
    id: str
    max_turns: int
    max_requests: int
    turns: int = 0
    attempts: int = 0
    cancelled: bool = False
    usage_log: list[Optional[Usage]] = field(default_factory=list)

    def token_counts(self):
        """Each component reports (known subtotal, number of missing measurements)."""
        counts = {}
        for key in ("input_tokens", "output_tokens", "total_tokens"):
            known = [getattr(row, key) for row in self.usage_log if row and getattr(row, key) is not None]
            counts[key] = (sum(known) if known else None, len(self.usage_log) - len(known))
        return counts

    def check(self):
        if self.cancelled:
            raise asyncio.CancelledError


@dataclass(frozen=True)
class AgentState:
    run_id: str
    call_id: str
    phase: str = "ready"
    turn: int = 0
    requests: int = 0
    pending: int = 0
    error: Optional[str] = None
    usage: tuple[Optional[Usage], ...] = ()


@dataclass(frozen=True)
class Policy:
    rounds: int
    seconds: float
    max_message_units: Optional[int] = None
    max_tools: int = 6
    transform_context: Callable = tuple
    convert_to_llm: Callable = tuple
    before_tool_call: Callable = allow
    after_tool_call: Callable = serialize
    retry_without_tools: Optional[Callable] = None
    on_text: Optional[Callable[[str], None]] = None
    # Trusted, synchronous write barrier. Unlike observers, failures must stop the loop.
    record: Optional[Callable] = None


def check_pairs(messages):
    pending = deque()
    for message in messages:
        if isinstance(message, ToolResult):
            ensure(pending and pending.popleft() == message.call_id)
        else:
            ensure(not pending and isinstance(message, (TextMessage, ModelResponse)))
            if isinstance(message, ModelResponse):
                pending.extend(call.id for call in message.tool_calls)
    ensure(not pending)


class Agent:
    def __init__(self, run: AgentRun, complete: Complete):
        self.run = run
        self._complete = complete
        self._listeners = []
        self._owner = None
        self._state = None

    @property
    def state(self):
        return self._state

    def subscribe(self, listener):
        self._listeners.append(listener)

        def unsubscribe():
            if listener in self._listeners:
                self._listeners.remove(listener)
        return unsubscribe

    def abort(self):
        self.run.cancelled = True
        if self._owner and self._owner is not asyncio.current_task():
            self._owner.cancel()

    def _emit(self, phase, **values):
        self._state = replace(self._state, phase=phase, **values)
        for listener in tuple(self._listeners):
            try:
                listener(self._state)
            except (Exception, asyncio.CancelledError):
                # Optional observers cannot interrupt a prompt or see its content.
                continue

    def _check(self):
        self.run.check()
        if asyncio.get_running_loop().time() >= self._deadline:
            raise asyncio.TimeoutError

    async def prompt(self, messages, policy: Policy, tools=(), *, call_id=None):
        self.run.check()
        ensure(self._owner is None)
        self._owner = asyncio.current_task()
        self._state = AgentState(self.run.id, call_id or str(uuid4()))
        self._start = len(self.run.usage_log)
        self._deadline = asyncio.get_running_loop().time() + policy.seconds
        error = None
        try:
            self._emit("agent_start")
            result = await asyncio.wait_for(self._loop(list(messages), policy, tools), policy.seconds)
            self._check()
            return result
        except asyncio.CancelledError:
            error = "cancelled"
            self.run.cancelled = True
            raise
        except asyncio.TimeoutError:
            error = "timeout"
            raise
        except Exception:
            error = "failed"
            raise
        finally:
            self._emit("agent_end", error=error, pending=0,
                       usage=tuple(self.run.usage_log[self._start:]))
            self._owner = None

    async def _request(self, history, policy, bindings, guards):
        self._check()
        selected = policy.transform_context(deepcopy(tuple(history)))
        messages = tuple(policy.convert_to_llm(selected))
        check_pairs(messages)
        definitions = tuple(deepcopy(b.definition) for b in bindings.values())

        def update(delta):
            self._check()
            self._emit("message_update")
            self._check()
            if isinstance(delta, TextDelta) and policy.on_text:
                policy.on_text(delta.text)

        request = ModelRequest(messages, definitions, policy.max_message_units,
                               max_tool_calls=policy.max_tools, on_delta=update)
        self._check()
        ensure(self.run.attempts < self.run.max_requests)
        self._emit("message_start", requests=self.state.requests + 1)
        try:
            self._check()
            for guard in guards:
                guard()
            self.run.attempts += 1
            count = len(self.run.usage_log)
            reply = await self._complete(request)
            ensure(isinstance(reply, ModelResponse))
            # The transport records physical sends, including failures. Injected models
            # may instead provide their usage only on the completed response.
            if len(self.run.usage_log) == count:
                self.run.usage_log.append(reply.usage)
            self._check()
            ensure(reply.stop_reason in ("stop", "tool_use", "unknown"))
            ensure(reply.stop_reason != "tool_use" or reply.tool_calls)
            return reply
        finally:
            self._emit("message_end", usage=tuple(self.run.usage_log[self._start:]))

    async def _loop(self, history, policy, tools):
        bindings = {item.definition.name: item for item in tools}
        ensure(len(bindings) == len(tools))
        # A final turn has no definitions, but its history still contains tool output.
        guards = tuple(item.authorize for item in tools if item.authorize is not None)
        ids, signatures = set(), set()
        for turn in range(1, policy.rounds + 1):
            self._check()
            ensure(self.run.turns < self.run.max_turns)
            self.run.turns += 1
            if turn == policy.rounds:
                bindings = {}  # Reserve the last turn for the final response.
            self._emit("turn_start", turn=turn)
            try:
                try:
                    reply = await self._request(history, policy, bindings, guards)
                except ModelError as exc:
                    if turn != 1 or not bindings or not policy.retry_without_tools:
                        raise
                    retry = policy.retry_without_tools(exc)
                    if retry is None:
                        raise
                    bindings = {}
                    reply = await self._request(retry, policy, bindings, guards)
                self._check()
                for guard in guards:
                    guard()
                if not reply.tool_calls:
                    ensure(isinstance(reply.content, str))
                    if policy.record:
                        policy.record(deepcopy(reply))
                    return reply
                ensure(turn < policy.rounds)
                batch = prepare(reply.tool_calls, bindings, ids, signatures, policy.max_tools)
                await self._execute(batch, history, reply, policy)
                if batch[0][0].terminal:
                    check_pairs(history[-2:])  # One exclusive call and its receipt.
                    return reply
            finally:
                self._emit("turn_end")
        raise ModelError()

    async def _execute(self, batch, history, reply, policy):
        for _, call in batch:
            self._check()
            policy.before_tool_call(deepcopy(call))
        if policy.record:
            policy.record(deepcopy(reply))
        history.append(reply)
        for i, (binding, call) in enumerate(batch):
            self._check()
            await asyncio.sleep(0)  # Let revocation interrupt a multi-tool batch.
            self._check()
            self._emit("tool_execution_start", pending=len(batch) - i)
            try:
                self._check()
                if binding.authorize:
                    binding.authorize()
                value = binding.execute(deepcopy(call.arguments))
                if isawaitable(value):
                    value = await value
                self._check()
                content = policy.after_tool_call(call, value)
                ensure(isinstance(content, str))
                result = ToolResult(call.id, content)
                if policy.record:
                    policy.record(result)
                history.append(result)
            finally:
                self._emit("tool_execution_end", pending=len(batch) - i - 1)
