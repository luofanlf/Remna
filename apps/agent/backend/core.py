"""One history per call. Only a skill can grant tools; model replies cannot add them."""
from dataclasses import dataclass

from ai import Complete, ModelError, ModelRequest, TextMessage, Tool, ToolCall, ToolResult
from ai.codec import decode

from .errors import require
from .inputs import fields, text
from .prompts import GRADE, GENERATE
from .reviews import compact, grading


@dataclass(frozen=True)
class Skill:
    prompt: str
    rounds: int
    seconds: int


GRADE_ANSWER = Skill(GRADE, 1, 55)
GENERATE_CARDS = Skill(GENERATE, 5, 285)


class SectionTools:
    """A read-only snapshot. No database, card backs, credentials or other segments."""
    def __init__(self, section, decks, fronts):
        self.section = section
        self.decks = decks[:60]
        self.fronts = fronts
        self.seen = set()
        self.ids = set()
        self.allowed = {
            "list_decks": ("列出已有分类名称", {}, lambda args: self.decks),
            "read_document": ("读本次授权的当前文档片段", {}, lambda args: self.section),
            "search_cards": ("按问题关键词查询可能重复的题目",
                             {"keyword": {"type": "string", "minLength": 1, "maxLength": 80}},
                             self.search),
        }

    def definitions(self):
        return tuple(Tool(name, description, {
            "type": "object", "properties": schema, "required": list(schema),
            "additionalProperties": False,
        }) for name, (description, schema, _) in self.allowed.items())

    def search(self, args):
        word = args["keyword"].lower()
        matches = []
        for front in self.fronts:
            if word in front.lower():
                matches.append(front[:200].encode("utf-16-le")[:400].decode("utf-16-le", "ignore"))
                if len(matches) == 8:
                    break
        return matches

    def batch(self, calls: tuple[ToolCall, ...]):
        # Validate the whole batch before executing even its first item.
        require(1 <= len(calls) <= 6)
        prepared = []
        for call in calls:
            require(text(call.id, 256) == call.id and call.id not in self.ids)
            require(call.name in self.allowed)
            _, schema, execute = self.allowed[call.name]
            args = dict(call.arguments)
            require(args.keys() == schema.keys())
            if call.name == "search_cards":
                args["keyword"] = text(args["keyword"], 80)
            signature = (call.name, args.get("keyword", "").lower())
            require(signature not in self.seen)
            self.seen.add(signature)
            self.ids.add(call.id)
            prepared.append((call.id, execute, args))
        return [ToolResult(call_id, compact(execute(args))) for call_id, execute, args in prepared]


def validate_feedback(result):
    feedback = grading({"result": {"response": "", "feedback": result}})["feedback"]
    forced = {"uncertain": None, "incorrect": "again", "correct": "good"}
    feedback["suggestedRating"] = forced.get(feedback["verdict"], feedback["suggestedRating"])
    return feedback


async def run(skill: Skill, source, complete: Complete, tools=None):
    """Exactly one model invocation per round, except for the documented capability retry."""
    require((skill is GENERATE_CARDS) == (tools is not None))
    messages = [TextMessage("system", skill.prompt), TextMessage("user", compact(source))]
    limit = 32000 if tools else None
    for index in range(skill.rounds):
        request = ModelRequest(tuple(messages), tools.definitions() if tools else (), max_message_units=limit)
        try:
            reply = await complete(request)
        except ModelError as exc:
            if index or not tools or exc.status not in (400, 422, 501):
                raise
            tools = None
            reply = await complete(ModelRequest(request.messages, max_message_units=limit))
        if not reply.tool_calls:
            require(isinstance(reply.content, str))
            output = decode(reply.content)
            if skill is GRADE_ANSWER:
                return validate_feedback(output)
            fields(output, "cards")
            return output["cards"]
        require(tools and index + 1 < skill.rounds)
        results = tools.batch(reply.tool_calls)
        messages.append(reply)
        messages.extend(results)
    raise ModelError()
