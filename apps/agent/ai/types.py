"""Values exchanged with a model. Credentials and executable tools stay outside."""
from dataclasses import dataclass
from typing import Awaitable, Callable, Literal, Optional, Union


@dataclass(frozen=True)
class Model:
    id: str
    context_window: Optional[int] = None
    supports_tools: Optional[bool] = None
    supports_stream: bool = False


@dataclass(frozen=True)
class TextMessage:
    role: Literal["system", "user"]
    content: str


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    parameters: dict


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: dict


@dataclass(frozen=True)
class ToolResult:
    call_id: str
    content: str


@dataclass(frozen=True)
class Usage:
    input_tokens: Optional[int] = None
    output_tokens: Optional[int] = None
    total_tokens: Optional[int] = None


@dataclass(frozen=True)
class ModelResponse:
    content: Optional[str]
    tool_calls: tuple[ToolCall, ...] = ()
    stop_reason: Literal["stop", "tool_use", "unknown"] = "unknown"
    usage: Optional[Usage] = None


Message = Union[TextMessage, ModelResponse, ToolResult]


@dataclass(frozen=True)
class ModelRequest:
    messages: tuple[Message, ...]
    tools: tuple[Tool, ...] = ()
    max_message_units: Optional[int] = None
    max_argument_units: int = 4096


Complete = Callable[[ModelRequest], Awaitable[ModelResponse]]
