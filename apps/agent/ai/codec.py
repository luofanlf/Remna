"""Strict model JSON, including JSON encoded inside tool arguments."""
import json

from .errors import ModelError


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def encode(value):
    try:
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError, RecursionError, OverflowError):
        raise ModelError() from None


def decode(value, *, normalize=None):
    try:
        data = json.loads(value, object_pairs_hook=_unique)
        if isinstance(data, dict):
            if normalize is not None:
                normalize(data)
            encode(data).encode()
            return data
    except (TypeError, ValueError, RecursionError, OverflowError):
        pass
    raise ModelError()
