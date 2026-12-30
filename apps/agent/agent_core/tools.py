"""Tool contracts and all-or-nothing preflight. Callbacks are supplied by the application."""
from copy import deepcopy
from dataclasses import dataclass
import json
from typing import Callable, Optional

from ai import ModelError, Tool, ToolCall
from ai.codec import encode


def ensure(condition):
    if not condition:
        raise ModelError()


@dataclass(frozen=True)
class Binding:
    definition: Tool
    execute: Callable
    validate: Callable = dict
    terminal: bool = False
    authorize: Optional[Callable] = None


# Reject type mismatches for the supported JSON primitives before running any
# tool in a batch. Each binding validates its nested shape and business limits.
TYPES = {"number": (int, float), "integer": (int,), "string": (str,), "array": (list,),
         "boolean": (bool,), "object": (dict,), "null": (type(None),)}


def prepare(calls, bindings, ids, signatures, limit):
    ensure(0 < len(calls) <= limit)
    batch = []
    for call in calls:
        ensure(isinstance(call, ToolCall) and isinstance(call.id, str)
               and call.id and call.id.strip().strip("\ufeff") == call.id
               and len(call.id.encode("utf-16-le")) <= 512 and call.id not in ids)
        ensure(isinstance(call.name, str) and call.name in bindings and isinstance(call.arguments, dict))
        binding = bindings[call.name]
        ensure(not binding.terminal or len(calls) == 1)
        schema = binding.definition.parameters
        ensure(set(schema.get("required", ())) <= call.arguments.keys() <= schema["properties"].keys())
        for key, value in call.arguments.items():
            kind = schema["properties"][key].get("type")
            ensure(type(value) in TYPES.get(kind, ()))
        args = binding.validate(deepcopy(call.arguments))
        signature = (call.name, json.dumps(args, sort_keys=True, allow_nan=False))
        ensure(signature not in signatures)
        ids.add(call.id)
        signatures.add(signature)
        batch.append((binding, ToolCall(call.id, call.name, args)))
    return batch


def allow(call):
    pass


def serialize(call, value):
    return encode(value)
