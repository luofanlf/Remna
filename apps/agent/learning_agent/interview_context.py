"""Build purpose-specific projections from the application's authorized session records."""
from ai import TextMessage
from ai.codec import encode
from .history import message_cost
from .interview import BUDGET, InterviewPrompt, LIMIT, MAX_FOLLOWUPS


def material(turn):
    # A direction is never an answer, an evaluation or an input to cards.
    return {k: v for k, v in turn.items() if k != "direction"}


def next_question(topic, direction, turns, history, groups):
    chain = 0
    for item in reversed(turns):
        if not item["parentTurnId"]:
            break
        chain += 1
    follow = bool(turns and turns[-1]["answer"] and chain < MAX_FOLLOWUPS)
    payload = dict(topic=topic.message.content, direction=direction,
                   remaining=LIMIT-len(turns), canFollowUp=follow,
                   asked=[dict(turnId=t["turnId"], focus=t["focus"], skipped=t["skipped"])
                          for t in turns])
    # Keep the current chain, including its direct evidence. Older exchanges
    # and incidental file tools can only be added as complete groups.
    first = max(0, len(turns) - chain - 1)
    required = groups([ref for t in turns[first:] for ref in t["evidenceIds"]])
    optional = []
    for n in reversed(range(len(turns))):
        dialogue, tools = history[n]
        if n >= first:
            required.append(dialogue)
            if tools:
                optional.append((None, tools))
        else:
            refs = groups(turns[n]["evidenceIds"])
            optional.append((n+1, [*dialogue, *tools, *(r for group in refs for r in group)]))
    prompt = InterviewPrompt("next", payload, turns, required, optional)
    prompt.first = first + 1 if turns else None
    return prompt


def review_batches(turns, covered, groups):
    remaining = [material(t) for t in turns if t["answer"] is not None][covered:]
    batches = []
    # Reserve space for instructions, tool definitions and possible follow-up reads.
    # Each real send is independently checked by InterviewPrompt.select.
    while remaining:
        for count in range(len(remaining), 0, -1):
            selected = remaining[:count]
            evidence = groups([ref for t in selected for ref in t["evidenceIds"]])
            payload = dict(turns=selected)
            cost = message_cost(TextMessage("user", encode(payload))) + sum(
                message_cost(r.message) for group in evidence for r in group)
            if cost > BUDGET - 9000 and count > 1:
                continue
            if count < len(remaining) and remaining[count]["parentTurnId"]:
                root = count - 1
                while root > 0 and selected[root]["parentTurnId"]:
                    root -= 1
                if root:  # Prefer to put the whole chain in the next batch.
                    continue
            batches.append(InterviewPrompt("review", payload, selected, evidence))
            remaining = remaining[count:]
            break
    return batches


def selected_cards(turns, points, items, groups):
    selected = {i["turnId"] for i in items}
    refs = [ref for item in items for ref in item["evidenceIds"]]
    original = [material(t) for t in turns if t["turnId"] in selected]
    for turn in original:
        turn["evidenceIds"] = [ref for ref in turn["evidenceIds"] if ref in refs]
    payload = dict(points=points, turns=original, items=items)
    return InterviewPrompt("cards", payload, original, groups(refs, selected_only=True))
