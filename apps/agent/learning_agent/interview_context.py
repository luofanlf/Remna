"""Build purpose-specific projections from the application's authorized session records."""
from . import interview
from .interview import InterviewPrompt, LIMIT, MAX_FOLLOWUPS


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
    for dialogue, _ in history[first:]:
        required.append(dialogue)

    # Select whole earlier chains before any unrelated project reads. A
    # follow-up without the answer it amends would misrepresent the user.
    optional = []
    end = first
    while end:
        root = end - 1
        while root and turns[root]["parentTurnId"]:
            root -= 1
        rows = [row for dialogue, _ in history[root:end] for row in dialogue]
        refs = groups([ref for t in turns[root:end] for ref in t["evidenceIds"]])
        optional.append((root + 1, rows + [row for group in refs for row in group]))
        end = root
    prompt = InterviewPrompt("next", payload, turns, required, optional)
    prompt.reads = [(n, tools) for n, (_, tools) in reversed(list(enumerate(history, 1))) if tools]
    prompt.first = first + 1 if turns else None
    return prompt


def review_batches(turns, covered, groups, definitions, *, imported=False):
    """Partition only at roots. Even an oversized chain must fail as a unit."""
    answered = [material(t) for t in turns if t["answer"] is not None]
    batches = []
    while covered < len(answered):
        # A partial v8 review might have stopped inside a chain. Include its
        # already graded prefix as context without grading those answers twice.
        root = covered
        while root and answered[root]["parentTurnId"]:
            root -= 1
        for end in range(len(answered), covered, -1):
            if end < len(answered) and answered[end]["parentTurnId"]:
                continue
            selected = answered[covered:end]
            evidence = groups([ref for t in answered[root:end] for ref in t["evidenceIds"]])
            payload = dict(turns=selected)
            if root < covered:
                payload["previousTurns"] = answered[root:covered]
            prompt = InterviewPrompt("review", payload, selected, evidence, imported=imported)
            # Reserve space for a follow-up project read. For a single chain
            # the actual request budget is the hard limit, checked on each send.
            if (any(not t["parentTurnId"] for t in selected[1:])
                    and prompt.estimate(definitions) > interview.BUDGET - 4096):
                continue
            batches.append(prompt)
            covered = end
            break
    return batches


def selected_cards(turns, points, items, groups, *, imported=False):
    selected = {i["turnId"] for i in items}
    refs = [ref for item in items for ref in item["evidenceIds"]]
    original = [material(t) for t in turns if t["turnId"] in selected]
    for turn in original:
        turn["evidenceIds"] = [ref for ref in turn["evidenceIds"] if ref in refs]
    payload = dict(points=points, turns=original, items=items)
    return InterviewPrompt("cards", payload, original, groups(refs, selected_only=True), imported=imported)
