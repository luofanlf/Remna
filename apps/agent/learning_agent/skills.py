"""The learning layer chooses the context, retry policy and meaning of an answer."""
from dataclasses import dataclass
from typing import Callable

from agent_core import Agent, Binding, Policy
from ai import ModelError, TextMessage, Tool
from ai.codec import decode, encode
from . import prompts


@dataclass(frozen=True)
class Skill:
    prompt: str
    rounds: int
    seconds: float


GRADE_ANSWER = Skill(prompts.GRADE, 1, 55)
GENERATE_CARDS = Skill(prompts.GENERATE, 5, 285)


def convert(messages):
    prompt, source, *history = messages
    return (TextMessage("system", prompt), TextMessage("user", encode(source)), *history)


async def grade(agent: Agent, source, validate: Callable):
    skill = GRADE_ANSWER
    reply = await agent.prompt((skill.prompt, source),
                               Policy(skill.rounds, skill.seconds, convert_to_llm=convert))
    feedback = validate(decode(reply.content))
    forced = {"uncertain": None, "incorrect": "again", "correct": "good"}
    feedback["suggestedRating"] = forced.get(feedback["verdict"], feedback["suggestedRating"])
    return feedback


def keyword(args):
    word = args["keyword"]
    if not isinstance(word, str):
        raise ModelError()
    word = word.strip().strip("\ufeff").strip()
    if not word or len(word.encode("utf-16-le")) > 160:
        raise ModelError()
    return {"keyword": word.lower()}


def tool(name, description, execute, properties=None, validate=dict, terminal=False):
    schema = {"type": "object", "properties": properties or {}, "required": list(properties or {}),
              "additionalProperties": False}
    return Binding(Tool(name, description, schema), execute, validate, terminal)


def section_tools(section, decks, fronts):
    def search(args):
        matches = []
        for front in fronts:
            if args["keyword"] in front.lower():
                matches.append(front[:200].encode("utf-16-le")[:400].decode("utf-16-le", "ignore"))
                if len(matches) == 8:
                    break
        return matches

    return (
        tool("list_decks", "列出已有分类名称", lambda _: decks[:60]),
        tool("read_document", "读本次授权的当前文档片段", lambda _: section),
        tool("search_cards", "按问题关键词查询可能重复的题目", search,
             {"keyword": {"type": "string", "minLength": 1, "maxLength": 80}}, keyword),
    )


async def generate(agent: Agent, source, tools):
    skill = GENERATE_CARDS
    context = (skill.prompt, source)

    def retry(error):
        return context if error.status in (400, 422, 501) else None

    policy = Policy(skill.rounds, skill.seconds, 32000, convert_to_llm=convert, retry_without_tools=retry)
    reply = await agent.prompt(context, policy, tools)
    result = decode(reply.content)
    if result.keys() != {"cards"}:
        raise ModelError()
    return result["cards"]
