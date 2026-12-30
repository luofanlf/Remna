"""Read-only file tools. Each invocation explores only its requested scope."""
import asyncio
from contextlib import contextmanager, ExitStack
from fnmatch import fnmatchcase
import os
import re
import stat
from threading import Event
import unicodedata

from agent_core import Binding
from ai import ModelError, Tool
from ai.codec import encode

# Per call, including traversal. Large outputs must leave room for another model turn.
MAX_ENTRIES = 4000
MAX_SCAN = 8 * 1024 * 1024
MAX_FILE = 1024 * 1024
MAX_OUTPUT = 8000
SKIP = {".git", ".hg", ".svn", ".ssh", ".aws", ".gnupg", ".config", ".venv", "venv",
        ".npmrc", ".netrc", ".pypirc", ".ds_store", "node_modules", "dist", "build",
        "__pycache__", "target", ".next", ".remna-transfer", "credentials", "credentials.json"}
BINARY = (".png", ".jpg", ".jpeg", ".gif", ".pdf", ".webp", ".mp3", ".mp4", ".wav", ".zip",
          ".gz", ".tar", ".sqlite", ".db", ".pyc", ".so", ".dylib", ".woff", ".woff2")
SECRET = re.compile(r"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:sk-|ghp_)[\w-]{16,}|"
                    r"(?:api[_-]?key|password|access[_-]?token|client[_-]?secret)\s*['\"]?\s*[:=]\s*['\"]?[\w./+-]{8,}",
                    re.IGNORECASE)


def normalized(value):
    return unicodedata.normalize("NFC", value).casefold()


def excluded(name):
    value = normalized(name)
    return (not name.isprintable() or value in SKIP
            or value.startswith((".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", ".secrets"))
            or value.endswith(BINARY + (".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".keystore",
                                        ".kdbx", ".remna", ".sqlite-wal", ".sqlite-shm"))
            or SECRET.search(value))


def components(path):
    if path == ".":
        return ()
    if not path or len(path) > 1024 or path.startswith(("/", "~")) or "\\" in path:
        raise ModelError()
    parts = path.split("/")
    if len(parts) > 32 or any(p in ("", ".", "..") or excluded(p) for p in parts):
        raise ModelError()
    return tuple(parts)


@contextmanager
def child(fd, name, directory):
    # Open a single component under a pinned parent, without following links.
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    opened = os.open(name, flags | (os.O_DIRECTORY if directory else 0), dir_fd=fd)
    try:
        info = os.fstat(opened)
        if not directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            raise PermissionError
        yield opened
    finally:
        os.close(opened)


class Truncated(Exception):
    pass


class Scan:
    def __init__(self, workspace, stopped):
        self.workspace = workspace
        self.stopped = stopped
        self.remaining = MAX_SCAN
        self.visits = MAX_ENTRIES
        self.space = MAX_OUTPUT
        self.skipped_large = False
        self.items = []

    def check(self):
        self.workspace.check()
        if self.stopped.is_set():
            raise InterruptedError

    def rules(self, fd, prefix, inherited):
        # Conservative subset: nested ignore files, simple names, globs and relative
        # paths. Never let a negation re-enable a file excluded by its parent.
        rules = list(inherited)
        for name in (".gitignore", ".ignore"):
            try:
                with child(fd, name, False) as source:
                    data = os.read(source, 65537)
            except FileNotFoundError:
                continue
            self.remaining -= len(data)
            if len(data) > 65536 or self.remaining < 0:
                raise Truncated
            for line in data.decode("utf-8-sig").splitlines():
                pattern = normalized(line.strip().rstrip("/"))
                if not pattern or pattern.startswith(("#", "!")):
                    continue
                if len(rules) >= 512 or len(pattern) > 512:
                    raise Truncated
                rules.append((len(prefix), pattern.lstrip("/"), "/" in pattern))
        return rules

    def entry(self, fd, prefix, name, rules):
        self.check()
        self.visits -= 1
        if self.visits < 0:
            raise Truncated
        if excluded(name):
            raise PermissionError
        path = prefix + (name,)
        relative = normalized("/".join(path))
        if len(relative) > 1024:
            raise PermissionError
        segments = relative.split("/")
        for start, pattern, anchored in rules:
            subject = "/".join(segments[start:]) if anchored else segments[-1]
            if (fnmatchcase(subject, pattern) or
                    ("**/" in pattern and fnmatchcase(subject, pattern.replace("**/", "")))):
                raise PermissionError
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if os.path.samestat(info, self.workspace.private_identity):
            raise PermissionError
        if stat.S_ISDIR(info.st_mode):
            return True
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise PermissionError
        return False

    def append(self, item):
        size = len(encode(item).encode("utf-8")) + 1
        if size > self.space or len(self.items) >= 200:
            raise Truncated
        self.space -= size
        self.items.append(item)

    def contents(self, fd, name, path, action, args):
        with child(fd, name, False) as source:
            length = os.fstat(source).st_size
            if length > MAX_FILE:
                self.skipped_large = True
                return
            if length > self.remaining:
                raise Truncated
            self.remaining -= length
            data = os.read(source, length)
        if len(data) != length or b"\x00" in data:
            raise PermissionError
        text = data.decode("utf-8-sig")
        if SECRET.search(text):
            raise PermissionError
        start = args.get("offset", 1)
        for number, line in enumerate(text.splitlines(), 1):
            if number % 128 == 0:
                self.check()
            if action == "read":
                if number < start:
                    continue
                if len(self.items) >= args["limit"]:
                    raise Truncated
                self.append({"line": number, "text": line})
            elif args["pattern"] in line:
                # Keep the match visible even on a long line.
                left = max(0, line.index(args["pattern"]) - 120) if len(line) > 500 else 0
                self.append({"path": path, "line": number, "text": line[left:left + 500],
                             "clipped": left > 0 or len(line) > 500})

    def visit(self, fd, prefix, rules, action, args):
        with os.scandir(fd) as entries:
            for item in entries:
                self.check()
                try:
                    directory = self.entry(fd, prefix, item.name, rules)
                    parts = prefix + (item.name,)
                    path = "/".join(parts)
                    if action == "ls":
                        self.append(path + ("/" if directory else ""))
                    elif directory:
                        if len(parts) >= 32:
                            raise Truncated
                        with child(fd, item.name, True) as sub:
                            self.visit(sub, parts, self.rules(sub, parts, rules), action, args)
                    elif action == "find":
                        pattern = args["pattern"]
                        if fnmatchcase(path if "/" in pattern else item.name, pattern) or (
                                pattern.startswith("**/") and fnmatchcase(path, pattern[3:])):
                            self.append(path)
                    else:
                        self.contents(fd, item.name, path, action, args)
                except (OSError, UnicodeError):
                    self.check()  # Revocation is never a skipped file.

    def run(self, action, args):
        self.check()
        truncated = False
        try:
            with ExitStack() as stack:
                fd = stack.enter_context(self.workspace.open_root())
                parts = components(args["path"])
                prefix = ()
                rules = self.rules(fd, prefix, ())
                for i, name in enumerate(parts):
                    if not self.entry(fd, prefix, name, rules):
                        if i != len(parts) - 1 or action not in ("read", "grep"):
                            raise PermissionError
                        self.contents(fd, name, args["path"], action, args)
                        break
                    fd = stack.enter_context(child(fd, name, True))
                    prefix += (name,)
                    rules = self.rules(fd, prefix, rules)
                else:
                    if action == "read":
                        raise PermissionError
                    self.visit(fd, prefix, rules, action, args)
        except Truncated:
            truncated = True
        except (OSError, UnicodeError):
            self.check()
            return {"error": "unavailable"}
        self.check()
        if action in ("ls", "find"):
            self.items.sort()
        result = {"items": self.items, "truncated": truncated or self.skipped_large}
        if truncated and action == "read" and self.items:
            result["nextOffset"] = self.items[-1]["line"] + 1
        return result


def create_read_only_tools(workspace):
    def bind(name, description, properties, required):
        def validate(args):
            args = dict(args)
            relative = args.get("path", ".")
            if relative.startswith("./"):
                relative = relative[2:] or "."
            if relative.endswith("/") and len(relative) > 1:
                relative = relative[:-1]
            args["path"] = relative
            parts = components(relative)
            if name == "read":
                if not parts or not (1 <= args.setdefault("offset", 1) <= MAX_FILE and
                                     1 <= args.setdefault("limit", 200) <= 200):
                    raise ModelError()
            if name in ("grep", "find") and not 1 <= len(args["pattern"]) <= 256:
                raise ModelError()
            return args

        async def execute(args):
            stopped = Event()
            try:
                result = await asyncio.to_thread(Scan(workspace, stopped).run, name, args)
                workspace.check()
                return result
            finally:
                stopped.set()

        schema = {"type": "object", "properties": properties, "required": required,
                  "additionalProperties": False}
        return Binding(Tool(name, description, schema), execute, validate, authorize=workspace.check)

    path = {"path": {"type": "string", "description": "相对工作目录的路径，根目录为 ."}}
    search = {**path, "pattern": {"type": "string", "minLength": 1, "maxLength": 256}}
    return (
        bind("read", "按行读取文本，offset 从 1 开始，limit 最多 200 行", {
            **path, "offset": {"type": "integer", "minimum": 1},
            "limit": {"type": "integer", "minimum": 1, "maximum": 200}}, ["path"]),
        bind("grep", "在文件或目录中按字面文本查找，返回相对路径与匹配行", search, ["pattern"]),
        bind("find", "按文件名或相对路径通配符查找文件", search, ["pattern"]),
        bind("ls", "列出目录的直接子项，目录以 / 结尾", path, []),
    )
