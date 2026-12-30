"""Capabilities of the current section only. No tool can persist a draft."""
from dataclasses import dataclass
from typing import Callable

from agent_core import Binding
from ai import ModelError, Tool
from ai.codec import encode

INLINE_UNITS = 2000
PREVIEW_UNITS = 320


def clip(value, units):
    return value.encode("utf-16-le")[:2 * units].decode("utf-16-le", "ignore")


def keyword(args):
    word = args["keyword"]
    if not isinstance(word, str):
        raise ModelError()
    word = word.strip().strip("\ufeff").strip()
    if not word or len(word.encode("utf-16-le")) > 160:
        raise ModelError()
    return {"keyword": word.lower()}


def schema(properties):
    return {"type": "object", "properties": properties, "required": list(properties),
            "additionalProperties": False}


def tool(name, description, execute, properties=None, validate=dict, terminal=False):
    return Binding(Tool(name, description, schema(properties or {})), execute, validate, terminal)


CARD = schema({key: {"type": "string", "minLength": 1, "maxLength": length}
               for key, length in (("front", 4000), ("back", 20000), ("category", 60), ("quote", 500))})


def candidates(value):
    if not isinstance(value, dict) or value.keys() != {"cards"}:
        raise ModelError()
    cards = value["cards"]
    if not isinstance(cards, list) or len(cards) > 20:
        raise ModelError()
    for card in cards:
        if not isinstance(card, dict) or card.keys() != CARD["properties"].keys():
            raise ModelError()
        for key, rule in CARD["properties"].items():
            field = card[key]
            if not isinstance(field, str) or not field.strip() or len(field.encode("utf-16-le")) > 2 * rule["maxLength"]:
                raise ModelError()
    return value


@dataclass
class Section:
    source: dict
    index: int
    total: int
    preferred: str
    instruction: str
    decks: Callable
    search: Callable
    authorize: Callable
    provided: bool = False

    def progress(self):
        return {"completed": self.index, "total": self.total, "current": self.index + 1}

    def context(self, full=False):
        self.authorize()
        part = self.source
        if full or len(part["text"].encode("utf-16-le")) <= 2 * INLINE_UNITS:
            self.provided = True
        else:
            part = {"location": part["location"], "text": clip(part["text"], PREVIEW_UNITS), "partial": True}
        return {"preferred": self.preferred, "request": self.instruction,
                "section": part, "progress": self.progress()}

    def before(self, call):
        self.authorize()
        if call.name == "save_drafts" and not self.provided:
            raise ModelError()

    def after(self, call, value):
        self.authorize()
        if call.name == "read_document":
            if value is not self.source:
                raise ModelError()
            self.provided = True
        elif call.name == "search_cards":
            value = [clip(front, 200) for front in value[:8]]
        elif call.name == "list_decks":
            value = value[:60]
        return encode(value)

    def tools(self):
        return (
            tool("list_decks", "列出已有分类名称", lambda _: self.decks()),
            tool("read_document", "读本次授权的当前文档片段", lambda _: self.source),
            tool("search_cards", "按问题关键词查询可能重复的题目", lambda args: self.search(args["keyword"]),
                 {"keyword": {"type": "string", "minLength": 1, "maxLength": 80}}, keyword),
            tool("get_document_progress", "查看已完成段数、总数和当前段序号", lambda _: self.progress()),
            tool("save_drafts", "单独提交本段候选并结束，等待应用核验，不直接入库",
                 lambda _: {"received": True}, {"cards": {"type": "array", "maxItems": 20, "items": CARD}},
                 candidates, terminal=True),
        )
