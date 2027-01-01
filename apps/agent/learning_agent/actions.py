"""The learning layer chooses the context, retry policy and meaning of an answer."""
from dataclasses import replace
from typing import Callable

from agent_core import Agent, Policy
from ai import ModelError, TextMessage
from ai.codec import decode, encode
from . import prompts
from .config import RunConfig
from .preview import GradePreview
from .tools import Section, candidates


GRADE_ANSWER = RunConfig("answer.grade", prompts.GRADE, rounds=1, seconds=55)
GENERATE_CARDS = RunConfig("cards.generate", prompts.GENERATE, rounds=5, seconds=285)


def convert(messages):
    prompt, source, *history = messages
    return (TextMessage("system", prompt), TextMessage("user", encode(source)), *history)


async def grade(agent: Agent, source, validate: Callable, publish=None):
    config = replace(GRADE_ANSWER, validate=validate)
    preview = GradePreview(publish) if publish else None
    policy = Policy(config.rounds, config.seconds, convert_to_llm=convert,
                    on_text=preview.append if preview else None)
    try:
        reply = await agent.prompt((config.system, source), policy)
    finally:
        if preview:
            preview.close()
    feedback = config.validate(decode(reply.content))
    forced = {"uncertain": None, "incorrect": "again", "correct": "good"}
    feedback["suggestedRating"] = forced.get(feedback["verdict"], feedback["suggestedRating"])
    return feedback


async def generate(agent: Agent, section: Section):
    config = replace(GENERATE_CARDS, tools=section.tools(), before_tool_call=section.before,
                     after_tool_call=section.after, authorize=section.authorize, validate=candidates)
    context = (config.system, section.context())

    def retry(error):
        if error.status in (400, 422, 501):
            return prompts.PLAIN, section.context(full=True)

    def select(messages):
        config.authorize()
        return messages

    policy = Policy(config.rounds, config.seconds, config.input_budget(True), transform_context=select,
                    convert_to_llm=convert, before_tool_call=config.before_tool_call,
                    after_tool_call=config.after_tool_call, retry_without_tools=retry)
    reply = await agent.prompt(context, policy, config.tools)
    if not section.provided:
        raise ModelError()
    if reply.tool_calls:
        call = reply.tool_calls[0]
        if call.name != "save_drafts" or (reply.content or "").strip():
            raise ModelError()
        value = call.arguments
    else:
        value = decode(reply.content)
    return config.validate(value)["cards"]
