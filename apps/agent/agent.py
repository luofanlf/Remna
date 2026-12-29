"""Remna v1. Only framed RPC messages may be written to stdout."""
import json
import sys
from uuid import uuid4

if __name__ == "__main__" and not getattr(sys, "frozen", False):
    from pathlib import Path
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from backend.prompts import GRADE, GENERATE

MAX_FRAME = 4 * 1024 * 1024
VERSION = 1


def send(request_id, **fields):
    frame = json.dumps({"jsonrpc": "2.0", "id": request_id, **fields},
                       ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    data = frame.encode("utf-8", "backslashreplace")
    if len(data) > MAX_FRAME:
        raise ValueError
    sys.stdout.buffer.write(data + b"\n")
    sys.stdout.buffer.flush()


def error(request_id, code):
    send(request_id, error={"code": code, "message": "Request rejected"})


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def decode(reply):
    try:
        return json.loads(reply["content"])
    except (KeyError, ValueError, TypeError):
        return None


def grade(task):
    answer = {key: task[key] for key in ("front", "back", "response")}
    messages = [{"role": "system", "content": GRADE},
                {"role": "user", "content": encode(answer)}]
    reply = yield "model.complete", {"messages": messages}
    feedback = decode(reply)
    if (isinstance(feedback, dict) and feedback.get("verdict") == "uncertain"
            and feedback.get("suggestedRating") in ("good", "again")):
        feedback["suggestedRating"] = None
    return feedback


def generate(task):
    source = {"preferred": task["preferred"], "request": task["instruction"], "section": task["section"]}
    messages = [{"role": "system", "content": GENERATE},
                {"role": "user", "content": encode(source)}]
    for _ in range(5):
        reply = yield "model.complete", {"messages": messages}
        calls = reply.get("tool_calls")
        if not calls:
            result = decode(reply)
            return result.get("cards") if isinstance(result, dict) else None
        messages.append({**reply, "role": "assistant"})
        for call in calls:
            # The host resolves the original name and arguments against this round.
            content = yield "tool.call", {"id": call["id"]}
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": content})


METHODS = {"answer.grade": grade, "section.generate": generate}


def valid_input(method, task):
    def text(value, limit, minimum=0):
        return (isinstance(value, str)
                and minimum <= len(value.encode("utf-16-le", "surrogatepass")) // 2 <= limit)

    if not isinstance(task, dict) or type(task.get("version")) is not int or task["version"] != VERSION:
        return False
    if method == "answer.grade":
        return (set(task) == {"version", "front", "back", "response"}
                and text(task["front"], 4000, 1) and text(task["back"], 20000, 1)
                and text(task["response"], 20000, 1) and bool(task["response"].strip()))
    section = task.get("section")
    return (set(task) == {"version", "section", "preferred", "instruction"}
            and text(task["preferred"], 60) and text(task["instruction"], 500)
            and isinstance(section, dict) and set(section) == {"text", "location"}
            and text(section["text"], 3800, 1) and text(section["location"], 100))


def serve():
    # One suspended generator per call. Only its matching reverse reply can advance it.
    pending = {}
    ready = False

    def advance(request_id, identity, job, value=None):
        try:
            method, args = job.send(value)
        except StopIteration as done:
            send(request_id, result=done.value)
            return
        reverse_id = str(uuid4())
        pending[reverse_id] = (request_id, identity, job)
        send(reverse_id, method=method, params={**identity, **args})

    while True:
        line = sys.stdin.buffer.readline(MAX_FRAME + 1)
        if not line or not line.endswith(b"\n"):
            return
        message = json.loads(line.decode("utf-8"))
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            return
        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params")
        if method == "task.cancel" and "id" not in message:
            for key, (_, identity, job) in list(pending.items()):
                if identity == params:
                    del pending[key]
                    job.close()
            continue
        if not isinstance(request_id, str):
            continue
        if method is None:
            waiting = pending.pop(request_id, None)
            if waiting:
                if "result" in message:
                    advance(*waiting, message["result"])
                else:
                    error(waiting[0], -32603)
            continue
        if method == "shutdown":
            send(request_id, result=None)
            return
        if method == "initialize" and not ready:
            if params != {"version": VERSION} or type(params["version"]) is not int:
                error(request_id, -32602)
                return
            ready = True
            send(request_id, result={"version": VERSION, "methods": list(METHODS)})
        elif ready and method in METHODS:
            if (not isinstance(params, dict) or set(params) != {"input", "taskId", "callId"}
                    or not all(isinstance(params[k], str) for k in ("taskId", "callId"))
                    or not valid_input(method, params["input"])):
                error(request_id, -32602)
                continue
            task = params.pop("input")
            advance(request_id, params, METHODS[method](task))
        else:
            error(request_id, -32601)


if __name__ == "__main__":
    try:
        if sys.argv[1:]:
            if (len(sys.argv) < 4 or sys.argv[1:3] != ["--backend-v2", "--data-dir"]
                    or sys.argv[4:] not in ([], ["--credentials-fd", "3"])):
                sys.exit(2)
            from backend.server import run
            run(sys.argv[3], 3 if len(sys.argv) == 6 else None)
        else:
            serve()
    except Exception:
        # No traceback, provider body or task material on the diagnostic channel.
        sys.exit(1)
