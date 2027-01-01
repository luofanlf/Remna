"""Trusted per-action settings. Never decode a run configuration from RPC or history."""
from dataclasses import dataclass
from typing import Callable, Optional

from agent_core.tools import allow, serialize


@dataclass(frozen=True)
class RunConfig:
    purpose: str
    system: str
    rounds: int = 5
    seconds: float = 90
    budget: int = 32000
    context_window: Optional[int] = None
    output_reserve: int = 2048
    tool_reserve: int = 2048
    tools: tuple = ()
    use_workspace: bool = False
    authorize: Callable = lambda: None
    before_tool_call: Callable = allow
    after_tool_call: Callable = serialize
    validate: Callable = allow

    def input_budget(self, with_tools):
        if self.context_window is None:
            return self.budget
        reserved = self.output_reserve + (self.tool_reserve if with_tools else 0)
        return min(self.budget, self.context_window * 9 // 10 - reserved)
