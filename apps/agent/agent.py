"""Remna v1. Only framed RPC messages may be written to stdout."""
import json
import sys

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


def serve():
    ready = False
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
        if not isinstance(request_id, str):
            continue
        if method == "shutdown":
            send(request_id, result=None)
            return
        if method == "initialize" and not ready:
            if params != {"version": VERSION} or type(params["version"]) is not int:
                error(request_id, -32602)
                return
            ready = True
            send(request_id, result={"version": VERSION, "methods": []})
        else:
            error(request_id, -32601)


if __name__ == "__main__":
    try:
        serve()
    except Exception:
        # No traceback, provider body or task material on the diagnostic channel.
        sys.exit(1)
