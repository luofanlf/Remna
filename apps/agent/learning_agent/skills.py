"""The learning layer chooses the context, retry policy and meaning of an answer."""
from dataclasses import dataclass
from typing import Callable

from agent_core import Agent, Policy
from ai import ModelError, TextMessage
from ai.codec import decode, encode
from . import prompts
from .preview import GradePreview
from .tools import Section, candidates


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


async def grade(agent: Agent, source, validate: Callable, publish=None):
    skill = GRADE_ANSWER
    preview = GradePreview(publish) if publish else None
    policy = Policy(skill.rounds, skill.seconds, convert_to_llm=convert,
                    on_text=preview.append if preview else None)
    try:
        reply = await agent.prompt((skill.prompt, source), policy)
    finally:
        if preview:
            preview.close()
    feedback = validate(decode(reply.content))
    forced = {"uncertain": None, "incorrect": "again", "correct": "good"}
    feedback["suggestedRating"] = forced.get(feedback["verdict"], feedback["suggestedRating"])
    return feedback


async def generate(agent: Agent, section: Section):
    skill = GENERATE_CARDS
    context = (skill.prompt, section.context())

    def retry(error):
        if error.status in (400, 422, 501):
            return prompts.PLAIN, section.context(full=True)

    def select(messages):
        section.authorize()
        return messages

    policy = Policy(skill.rounds, skill.seconds, 32000, transform_context=select,
                    convert_to_llm=convert, before_tool_call=section.before,
                    after_tool_call=section.after, retry_without_tools=retry)
    reply = await agent.prompt(context, policy, section.tools())
    if not section.provided:
        raise ModelError()
    if reply.tool_calls:
        call = reply.tool_calls[0]
        if call.name != "save_drafts" or (reply.content or "").strip():
            raise ModelError()
        value = call.arguments
    else:
        value = decode(reply.content)
    return candidates(value)["cards"]
