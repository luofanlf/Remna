"""M7-compatible text sections, source identity and read-only document views."""
import asyncio
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
import sys
from uuid import UUID

from .errors import Failure, check, require
from .inputs import SPACE, fields, now_ms, page, size, text
from .store import transaction

MAX_BYTES = 50_000_000
MAX_SECTIONS = 2000
UNITS = 3800
BREAK = re.compile(r"\n[" + SPACE + r"]*\n")


def document_id(value):
    require(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value))
    return value


def split_into(sections, value, number=None):
    value = value.strip(SPACE).replace("\r\n", "\n")
    if not value:
        return
    start, chunk = 1, ""

    def flush():
        nonlocal chunk
        if chunk:
            require(len(sections) < MAX_SECTIONS)
            location = f"第 {number} 页" if number else f"第 {start} 段起"
            sections.append({"location": location, "text": text(chunk, UNITS)})
            chunk = ""

    for index, part in enumerate(BREAK.split(value), 1):
        if size(chunk) + size(part) + 2 > UNITS:
            flush()
        if not chunk:
            start = index
        # Index UTF-16 units as M7 does. Never cut a high/low surrogate pair.
        encoded = part.encode("utf-16-le")
        offset = 0
        while len(encoded) - offset > UNITS * 2:
            end = offset + UNITS * 2
            if 0xd8 <= encoded[end - 1] <= 0xdb:
                end -= 2
            chunk = encoded[offset:end].decode("utf-16-le")
            flush()
            offset = end
        chunk += ("\n\n" if chunk else "") + encoded[offset:].decode("utf-16-le")
    flush()


def extract_pdf(data):
    # Load only when requested. The isolated development interpreter uses -I -S.
    if not getattr(sys, "frozen", False):
        vendor = str(Path(__file__).resolve().parents[1] / "dist/pdf")
        if vendor not in sys.path:
            sys.path.append(vendor)
    # Parser diagnostics may include source bytes. Keep them off the protocol and stderr.
    import logging
    logger = logging.getLogger("pypdf")
    if not logger.handlers:
        logger.addHandler(logging.NullHandler())
    logger.propagate = False
    try:
        from pypdf import PdfReader
    except ImportError:
        raise Failure(-32007, "PDF support unavailable") from None
    sections = []
    try:
        reader = PdfReader(BytesIO(data), strict=True)
        require(not reader.is_encrypted)
        remaining = MAX_BYTES
        for number, pdf_page in enumerate(reader.pages, 1):
            value = pdf_page.extract_text()
            remaining -= len(value.encode())
            require(remaining >= 0)
            split_into(sections, value, number)
        return sections
    except Exception:
        raise Failure(-32602, "Invalid PDF") from None


def consume(root, token):
    require(isinstance(token, str) and str(UUID(token)) == token)
    path = root / (token + ".upload")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        path.unlink()
        require(0 < info.st_size <= MAX_BYTES)
        data = file.read(MAX_BYTES + 1)
        require(len(data) == info.st_size)
        return data


def validate_sources(db):
    """Check saved document identity and resume boundaries before committing a restore."""
    for row in db.execute("SELECT id,sections FROM documents"):
        key = row["id"]
        require(sha256(row["sections"].encode()).hexdigest() == key)
        sections = json.loads(row["sections"])
        require(isinstance(sections, list) and 1 <= len(sections) <= MAX_SECTIONS)
        for section in sections:
            fields(section, "text location")
            text(section["text"], UNITS)
            require(isinstance(section["location"], str) and size(section["location"]) <= 100)
        completed = db.execute("""SELECT section FROM completed_sections
            WHERE document_id=? ORDER BY section""", (key,))
        indices = [entry[0] for entry in completed]
        require(len(indices) <= len(sections) and indices == list(range(len(indices))))
        for index, quote in db.execute("SELECT section,quote FROM drafts WHERE document_id=?", (key,)):
            require(0 <= index < len(indices) and quote and quote in sections[index]["text"])


def source(db, key):
    row = db.execute("SELECT * FROM documents WHERE id=?", (document_id(key),)).fetchone()
    check(row)
    return {"id": key, "title": row["title"], "sections": json.loads(row["sections"])}


class Documents:
    def __init__(self, store):
        self.db, self.root = store.db, store.transfer

        self.importing = False

    async def import_source(self, p):
        check(not self.importing)
        self.importing = True
        try:
            prepared = await asyncio.to_thread(self.prepare, p)
            return self.store_source(p, prepared)
        finally:
            self.importing = False

    def add(self, p):
        return self.store_source(p, self.prepare(p))

    def prepare(self, p):
        sections = []
        if "text" in p:
            fields(p, "title text", "expectedId")
            require(isinstance(p["text"], str) and len(p["text"].encode()) <= MAX_BYTES)
            split_into(sections, p["text"])
        else:
            fields(p, "title token format", "expectedId")
            require(p["format"] in ("pdf", "txt", "md", "markdown"))
            data = consume(self.root, p["token"])
            if p["format"] == "pdf":
                sections = extract_pdf(data)
            else:
                split_into(sections, data.decode("utf-8-sig"))
        require(sections)
        title = text(p["title"], 512)
        raw = json.dumps(sections, separators=(",", ":"), ensure_ascii=False)
        key = sha256(raw.encode()).hexdigest()
        return key, title, raw, sections

    def store_source(self, p, prepared):
        key, title, raw, sections = prepared
        existing = self.db.execute("SELECT title FROM documents WHERE id=?", (key,)).fetchone()
        expected = document_id(p["expectedId"]) if "expectedId" in p else None
        # PDF extractors can disagree. Require the previous or explicitly approved hash.
        mismatch = expected != key and (expected is not None or p.get("format") == "pdf" and not existing)
        if not existing and not mismatch:
            with transaction(self.db):
                self.db.execute("INSERT INTO documents VALUES(?,?,?,?)", (key, title, raw, now_ms()))
        return {"id": key, "title": existing[0] if existing else title, "existing": bool(existing),
                "requiresConfirmation": mismatch, "total": len(sections),
                "sample": sections[:1] if mismatch else []}

    def list(self, p):
        fields(p, optional="offset limit")
        rows = self.db.execute("""SELECT id,title FROM documents ORDER BY created_at DESC,rowid
                               LIMIT ? OFFSET ?""", page(p))
        return [dict(row) for row in rows]

    def get(self, p):
        fields(p, "id", "offset limit")
        limit, offset = page(p, 50)
        doc = source(self.db, p["id"])
        return {**doc, "total": len(doc["sections"]), "sections": doc["sections"][offset:offset + limit]}
