"""Strict model JSON, including JSON encoded inside tool arguments."""
import json

from .errors import ModelError


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def decode(value):
    try:
        data = json.loads(value, object_pairs_hook=_unique)
        json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        if isinstance(data, dict):
            return data
    except (TypeError, ValueError, RecursionError, OverflowError):
        pass
    raise ModelError()
