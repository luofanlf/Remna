import time
from uuid import UUID, uuid4
from .errors import require


def now_ms():
    return time.time_ns() // 1_000_000


def new_id():
    return str(uuid4())


def uuid_value(key):
    try:
        require(isinstance(key, str) and str(UUID(key)) == key)
    except ValueError:
        require(False)
    return key


def fields(obj, required="", optional=""):
    require(isinstance(obj, dict) and set(required.split()) <= obj.keys()
            <= set(required.split() + optional.split()))


def integer(value, low=0, high=2**53 - 1):
    require(type(value) is int and low <= value <= high)
    return value


def size(text):
    return len(text.encode("utf-16-le")) // 2


# ECMAScript String.trim, including BOM.
SPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def text(value, maximum):
    require(isinstance(value, str))
    value = value.strip(SPACE)
    require(0 < size(value) <= maximum)
    return value


def identifier(value):
    # Early migration fixtures also contain short IDs, preserved verbatim.
    require(isinstance(value, str) and 0 < len(value) <= 128 and value.isascii()
            and all(c.isalnum() or c in "-_" for c in value))
    return value


def reference(p):
    return identifier(p["id"]), integer(p["revision"], 1)


def page(p, maximum=100):
    return integer(p.get("limit", maximum), 1, maximum), integer(p.get("offset", 0))
