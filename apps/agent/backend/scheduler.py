"""FSRS-6 defaults-v1, adapted from ts-fsrs 5.4.2 (see ts-fsrs.LICENSE).

Only the M7 settings are supported. Dates are UTC and fuzz is disabled.
"""
from datetime import datetime, timedelta, timezone
import json
from math import exp, floor, log

from .errors import check
from .inputs import integer

MODEL = "v5.4.2 using FSRS-6.0/defaults-v1"
NEW, LEARNING, REVIEW, RELEARNING = range(4)
AGAIN, HARD, GOOD, EASY = GRADES = (1, 2, 3, 4)
DAY = 86400000
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
W = (0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001,
     1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014,
     1.8729, 0.5425, 0.0912, 0.0658, 0.1542)


def rounded(x):
    # JS Math.round breaks half ties toward positive infinity.
    value = floor(x * 100000000 + 0.5) / 100000000
    # JSON.stringify emits whole numbers without a trailing .0.
    return int(value) if value.is_integer() else value


FACTOR = rounded(exp(-log(0.9) / W[20]) - 1)
MODIFIER = rounded((0.9 ** (-1 / W[20]) - 1) / FACTOR)


def iso(ms):
    return (EPOCH + timedelta(milliseconds=ms)).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_state(raw, due):
    card = json.loads(raw)
    check(isinstance(card, dict) and card.get("due") == iso(due))
    for key in ("reps", "lapses", "scheduled_days", "elapsed_days"):
        integer(card.get(key))
    state = integer(card.get("state"), LEARNING, RELEARNING)
    integer(card.get("learning_steps"), 0, 1 if state == LEARNING else 0)
    for key, low, high in (("stability", 0.001, 36500), ("difficulty", 1, 10)):
        check(type(card.get(key)) in (int, float) and low <= card[key] <= high)
    check(isinstance(card.get("last_review"), str))
    last = datetime.strptime(card["last_review"], "%Y-%m-%dT%H:%M:%S.%fZ").date()
    return card, (last - EPOCH.date()).days


def initial_difficulty(grade):
    return rounded(W[4] - exp((grade - 1) * W[5]) + 1)


def memory(card, elapsed, grade):
    if not card:
        return W[grade - 1], max(1, initial_difficulty(grade))
    s, d = card["stability"], card["difficulty"]
    delta = rounded(-W[6] * (grade - GOOD) * (10 - d) / 9)
    difficulty = rounded(W[7] * initial_difficulty(EASY) + (1 - W[7]) * (d + delta))
    recall = rounded((1 + FACTOR * elapsed / s) ** -W[20])
    if not elapsed:
        change = s ** -W[19] * exp(W[17] * (grade - GOOD + W[18]))
        stability = s * (max(1, change) if grade >= HARD else change)
    elif grade == AGAIN:
        forgotten = W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * exp((1 - recall) * W[14])
        stability = min(forgotten, s / exp(W[17] * W[18]))
    else:
        scale = {HARD: W[15], GOOD: 1, EASY: W[16]}[grade]
        growth = exp(W[8]) * (11 - d) * s ** -W[9] * (exp((1 - recall) * W[10]) - 1)
        stability = s * (1 + growth * scale)
    return rounded(min(36500, max(0.001, stability))), min(10, max(1, difficulty))


def learning_step(state, step, grade):
    if state == REVIEW:
        return (10, 0) if grade == AGAIN else (0, 0)
    if state == RELEARNING:
        return ({AGAIN: 10, HARD: 15}.get(grade, 0), 0)
    if grade == AGAIN:
        return 1, 0
    if grade == HARD:
        return 6, step
    if grade == GOOD and step == 0:
        return 10, 1
    return 0, 0


def candidates(previous, at):
    card, last_day = previous or ({}, at // DAY)
    elapsed = at // DAY - last_day
    check(elapsed >= 0)
    state = card.get("state", NEW)
    memories = {g: memory(card, elapsed, g) for g in GRADES}
    days = {g: min(36500, max(1, floor(s * MODIFIER + 0.5))) for g, (s, _) in memories.items()}
    if state == REVIEW:
        days[HARD] = min(days[HARD], days[GOOD])
        days[GOOD] = max(days[GOOD], days[HARD] + 1)
        days[EASY] = max(days[EASY], days[GOOD] + 1)

    options = []
    for grade, (stability, difficulty) in memories.items():
        minutes, step = learning_step(state, card.get("learning_steps", 0), grade)
        due = at + (minutes * 60000 if minutes else days[grade] * DAY)
        next_state = REVIEW
        if minutes:
            next_state = RELEARNING if state in (REVIEW, RELEARNING) else LEARNING
        snapshot = {
            "due": iso(due), "stability": stability, "difficulty": difficulty,
            "elapsed_days": elapsed, "scheduled_days": 0 if minutes else days[grade],
            "reps": card.get("reps", 0) + 1,
            "lapses": card.get("lapses", 0) + int(state == REVIEW and grade == AGAIN),
            "learning_steps": step, "state": next_state, "last_review": iso(at),
        }
        options.append({"grade": grade, "dueAt": due, "state": snapshot})
    return options
