"""Best-effort display of a prefix. Never used as the final answer or as model input."""
import asyncio
import json

LISTS = ("covered", "missing", "errors")
FIELDS = {"feedback", *LISTS, "verdict", "suggestedRating"}
MAX_PREFIX = 256 * 1024
INTERVAL = 0.05


def units(value):
    return len(value.encode("utf-16-le")) // 2


def partial_string(raw):
    # A token can split a backslash escape or either half of a JSON surrogate pair.
    # Only complete the trailing quote for display, never repair structured data.
    last = raw.rfind("\\")
    if last >= 0 and (last == len(raw) - 1 or (raw[last:last + 2] == "\\u" and len(raw) - last < 6)):
        run = len(raw[:last + 1]) - len(raw[:last + 1].rstrip("\\"))
        if run % 2:
            raw = raw[:last]
    text = json.loads(raw + '"')
    if text and 0xD800 <= ord(text[-1]) <= 0xDBFF:
        text = text[:-1]
    return text


def snapshot(raw):
    """Read only the flat grading schema. Stop at the first incomplete field."""
    decoder = json.JSONDecoder()
    result = dict(feedback="", covered=[], missing=[], errors=[])
    seen = set()
    pos = 0

    def peek():
        nonlocal pos
        while pos < len(raw) and raw[pos] in " \t\r\n":
            pos += 1
        if pos == len(raw):
            raise EOFError
        return raw[pos]

    def take(char):
        nonlocal pos
        if peek() != char:
            raise ValueError
        pos += 1

    def string():
        nonlocal pos
        if peek() != '"':
            raise ValueError
        value, pos = decoder.raw_decode(raw, pos)
        return value

    try:
        take("{")
        while peek() != "}":
            if seen:
                take(",")
            key = string()
            if key not in FIELDS or key in seen:
                return None
            seen.add(key)
            take(":")
            if key in LISTS:
                take("[")
                items = result[key]
                while peek() != "]":
                    if items:
                        take(",")
                    value = string()
                    if len(items) >= 30 or units(value) > 1000:
                        return None
                    items.append(value)
                take("]")
            elif key == "feedback":
                try:
                    value = string()
                except json.JSONDecodeError:
                    value = partial_string(raw[pos:])
                    pos = len(raw)
                if units(value) > 3000:
                    return None
                result[key] = value
            elif key == "suggestedRating" and peek() == "n":
                for char in "null":
                    take(char)
            else:
                string()  # Skip verdict and rating even when they arrive first.
    except (EOFError, json.JSONDecodeError):
        pass
    except ValueError:
        return None
    return result if any(result.values()) else None


class GradePreview:
    """Publish small, replaceable snapshots with one pending trailing update."""
    def __init__(self, publish):
        self.publish = publish
        self.buffer = []
        self.size = 0
        self.last = None
        self.next_time = 0
        self.timer = None

    def append(self, text):
        self.size += len(text)
        if self.size > MAX_PREFIX:
            self.close()
            return
        self.buffer.append(text)
        loop = asyncio.get_running_loop()
        if self.timer is None:
            if loop.time() >= self.next_time:
                self.flush()
            else:
                self.timer = loop.call_at(self.next_time, self.flush)

    def flush(self):
        self.timer = None
        self.next_time = asyncio.get_running_loop().time() + INTERVAL
        raw = "".join(self.buffer)
        self.buffer = [raw]
        value = snapshot(raw)
        if value and value != self.last:
            self.last = value
            self.publish(value)

    def close(self):
        if self.timer:
            self.timer.cancel()
        self.buffer.clear()
