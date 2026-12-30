"""Shared model HTTP. No environment proxies, redirects or implicit retries."""
import asyncio
import http.client
import os
import re
import socket
import ssl
import threading
from urllib.parse import urlsplit

from .codec import decode
from .errors import ModelError

TIMEOUT = 45
MAX_REPLY = 4 * 1024 * 1024


class Exchange:
    """One synchronous stdlib connection in a worker. Cancellation shuts down its socket."""
    def __init__(self):
        self.sent = False
        self.cancelled = threading.Event()
        self.sock = None
        self.conn = None

    def abort(self):
        self.cancelled.set()
        sock = self.sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def _open(self, url, key, content_type, body, stream):
        target = urlsplit(url)
        if (not target.hostname or target.username is not None or target.password is not None
                or target.query or target.fragment):
            raise ModelError()
        if target.scheme == "https":
            context = ssl.create_default_context()
            if os.path.isfile("/etc/ssl/cert.pem"):
                context.load_verify_locations("/etc/ssl/cert.pem")
            conn = http.client.HTTPSConnection(target.hostname, target.port, timeout=TIMEOUT, context=context)
        elif target.scheme == "http" and target.hostname in ("127.0.0.1", "localhost", "::1"):
            conn = http.client.HTTPConnection(target.hostname, target.port, timeout=TIMEOUT)
        else:
            raise ModelError()
        self.conn = conn
        conn.connect()
        self.sock = conn.sock
        if self.cancelled.is_set():
            conn.close()
            raise ModelError()
        accept = "text/event-stream, application/json" if stream else "application/json"
        headers = {"Content-Type": content_type, "Accept": accept}
        if key:
            headers["Authorization"] = "Bearer " + key
        conn.request("POST", target.path, body, headers)
        self.sent = True
        reply = conn.getresponse()
        if not 200 <= reply.status < 300:
            reply.close()
            raise ModelError(reply.status)
        return reply

    async def _io(self, operation, *args):
        left = self.deadline - asyncio.get_running_loop().time()
        try:
            return await asyncio.wait_for(asyncio.to_thread(operation, *args), left)
        except (asyncio.TimeoutError, socket.timeout):
            raise ModelError(reason="timeout") from None
        except (OSError, http.client.HTTPException):
            raise ModelError(reason="network") from None
        except ValueError:
            raise ModelError() from None

    async def request(self, url, key, content_type, body, on_event=None):
        self.deadline = asyncio.get_running_loop().time() + TIMEOUT
        reply = None
        try:
            reply = await self._io(self._open, url, key, content_type, body, on_event is not None)
            if on_event is not None and reply.headers.get_content_type() == "text/event-stream":
                await self._events(reply, on_event)
                return None
            # Some compatible endpoints honor the request but return one ordinary JSON body.
            raw = await self._io(reply.read, MAX_REPLY + 1)
            if len(raw) > MAX_REPLY or reply.length:
                raise ModelError()
            return decode(raw.decode("utf-8"))
        except UnicodeError:
            raise ModelError() from None
        finally:
            self.abort()
            if reply is not None:
                reply.close()
            if self.conn is not None:
                self.conn.close()

    async def _events(self, reply, on_event):
        # read1 never waits for an entire buffer. Split before decoding so a UTF-8
        # code point, line ending, or data field can span arbitrary HTTP chunks.
        remaining = MAX_REPLY
        line = bytearray()
        data = []
        cr = False
        first = True
        while True:
            chunk = await self._io(reply.read1, min(8192, remaining + 1))
            remaining -= len(chunk)
            if not chunk or remaining < 0:
                raise ModelError()  # EOF is not an end marker.
            start = 0
            for match in re.finditer(rb"[\r\n]", chunk):
                part = chunk[start:match.start()]
                start = match.end()
                paired = cr and not part and match[0] == b"\n"
                cr = match[0] == b"\r"
                if paired:
                    continue
                line.extend(part)
                field = line.decode("utf-8-sig" if first else "utf-8")
                first = False
                line.clear()
                if field.startswith("data:"):
                    data.append(field[6:] if field.startswith("data: ") else field[5:])
                elif not field and data:
                    payload = "\n".join(data)
                    data.clear()
                    if payload.strip() == "[DONE]":
                        return
                    await on_event(decode(payload))
            line.extend(chunk[start:])
            if start < len(chunk):
                cr = False
