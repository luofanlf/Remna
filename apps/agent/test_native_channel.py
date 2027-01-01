"""Exercise the private socket with synthetic replies, without native storage."""
import asyncio
import json
import socket
import unittest
from unittest.mock import patch

from backend.credentials import CHANNEL_CLOSED, CHANNEL_TIMEOUT, UNAVAILABLE, NativeChannel, Settings
from backend.errors import Failure


class NativeChannelTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        local, peer = socket.socketpair()
        self.channel = NativeChannel(local.detach(), "test")
        self.settings = Settings(self.channel)
        self.reader, self.writer = await asyncio.open_connection(sock=peer)

    async def asyncTearDown(self):
        self.channel.close()
        self.writer.close()
        await self.writer.wait_closed()

    async def receive(self):
        return json.loads(await asyncio.wait_for(self.reader.readline(), 2))

    def frame(self, packet, **reply):
        return (json.dumps(dict(id=packet["id"], instanceId="test", **reply)) + "\n").encode()

    async def check_read(self, kind):
        reading = asyncio.create_task(self.settings.read(dict(kind=kind)))
        packet = await self.receive()
        self.assertEqual((packet["kind"], packet["op"]), (kind, "read"))
        record = dict(base="https://example.invalid", model=kind, hasKey=True)
        self.writer.write(self.frame(packet, result=dict(record, version="1")))
        self.assertEqual(await reading, record)

    async def test_timeout_drains_partial_reply_without_replaying_or_leaking_it(self):
        with patch("backend.credentials.REQUEST_SECONDS", 0.1):
            task = asyncio.create_task(self.channel.request("text", "resolve"))
            packet = await self.receive()
            late = self.frame(packet, result={"key": "mock-only"})
            self.writer.write(late[:12])
            with self.assertRaises(Failure) as timeout:
                await task
            self.assertEqual(timeout.exception.code, CHANNEL_TIMEOUT)
            # A queued operation that times out must not be sent later.
            with self.assertRaises(Failure) as queued:
                await self.channel.request("text", "save")
            self.assertEqual(queued.exception.code, CHANNEL_TIMEOUT)
        self.writer.write(late[12:])
        await self.check_read("speech")
        await self.check_read("text")

    async def test_repeated_cancellation_cannot_interrupt_drain(self):
        task = asyncio.create_task(self.channel.request("speech", "resolve"))
        packet = await self.receive()
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.writer.write(self.frame(packet, result={"key": "mock-only"}))
        await self.check_read("text")

    async def test_cancel_wins_when_reply_has_just_completed(self):
        async def finish(packet):
            # Cancel in the same loop turn as the result becomes available.
            task.cancel()
            return {"key": "mock-only"}

        with patch.object(self.channel, "_serialized", finish):
            task = asyncio.create_task(self.channel.request("text", "resolve"))
            with self.assertRaises(asyncio.CancelledError):
                await task

    async def test_denied_read_is_recoverable_but_wrong_identity_closes_channel(self):
        task = asyncio.create_task(self.settings.read(dict(kind="text")))
        self.writer.write(self.frame(await self.receive(), error=True))
        with self.assertRaises(Failure) as denied:
            await task
        self.assertEqual(denied.exception.code, UNAVAILABLE)
        await self.check_read("speech")
        task = asyncio.create_task(self.settings.read(dict(kind="text")))
        await self.receive()
        self.writer.write(self.frame({"id": "wrong"}, result={}))
        with self.assertRaises(Failure) as invalid:
            await task
        self.assertEqual(invalid.exception.code, CHANNEL_CLOSED)
        with self.assertRaises(Failure) as closed:
            await self.settings.read(dict(kind="speech"))
        self.assertEqual(closed.exception.code, CHANNEL_CLOSED)
