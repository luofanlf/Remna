"""Shared model HTTP. No environment proxies, redirects or implicit retries."""
import asyncio
import http.client
import os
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

    def abort(self):
        self.cancelled.set()
        sock = self.sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def post(self, url, key, content_type, body):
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
        try:
            conn.connect()
            self.sock = conn.sock
            if self.cancelled.is_set():
                raise ModelError()
            headers = {"Content-Type": content_type, "Accept": "application/json"}
            if key:
                headers["Authorization"] = "Bearer " + key
            conn.request("POST", target.path, body, headers)
            self.sent = True
            with conn.getresponse() as reply:
                if not 200 <= reply.status < 300:
                    raise ModelError(reply.status)
                raw = reply.read(MAX_REPLY + 1)
                if len(raw) > MAX_REPLY or reply.length:
                    raise ModelError()
                return decode(raw.decode("utf-8"))
        finally:
            self.sock = None
            conn.close()

    async def request(self, url, key, content_type, body):
        try:
            return await asyncio.wait_for(asyncio.to_thread(self.post, url, key, content_type, body), TIMEOUT)
        except (asyncio.TimeoutError, socket.timeout):
            raise ModelError(reason="timeout") from None
        except (OSError, http.client.HTTPException):
            raise ModelError(reason="network") from None
        except ValueError:
            raise ModelError() from None
        finally:
            self.abort()
