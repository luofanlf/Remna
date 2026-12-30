"""Opt-in macOS QA. Only the installed native sender can read the live test credential."""
import asyncio
import http.client
import os
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps/agent"))

from ai import Model, ModelError
from ai.openai_compatible import OpenAICompatible
from ai.transport import Exchange, TIMEOUT
from backend.errors import Failure
from backend.inputs import new_id
from backend.server import Backend

HELPER = Path.home() / "Library/Application Support/RemnaLiveQA/remna-live"
BASE = "https://api.deepseek.com"
MODEL = "deepseek-flash"
NOTE = "Redis 的 AOF 持久化会追加记录写命令。重启时，Redis 可以重放这些命令来恢复数据。"


class LiveExchange(Exchange):
    """Use a private socket in place of the desktop's HTTPS connection. No local listener."""
    process = None

    def _open(self, url, key, content_type, body, stream):
        if url != BASE + "/chat/completions" or key or not stream or content_type != "application/json":
            raise ModelError()
        self.sock, child = socket.socketpair()
        self.sock.settimeout(TIMEOUT)
        with child:
            self.process = subprocess.Popen([HELPER, "post"], stdin=child, stdout=child,
                                            stderr=subprocess.DEVNULL, env={})
        if self.cancelled.is_set():
            self.abort()
            raise ModelError()
        self.sock.sendall(body)
        self.sock.shutdown(socket.SHUT_WR)
        self.sent = True
        response = http.client.HTTPResponse(self.sock)
        try:
            response.begin()
            if not 200 <= response.status < 300:
                raise ModelError(response.status)
            return response
        except BaseException:
            response.close()
            raise

    def abort(self):
        super().abort()
        if self.sock:
            self.sock.close()
        if self.process:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait()


class LiveSettings:
    async def stored(self, kind):
        return {"version": MODEL}

    async def text_client(self, purpose, *, version, usage_log):
        if purpose != "chat" or version != MODEL:
            raise ModelError()
        return OpenAICompatible(BASE, Model(MODEL, supports_stream=True), "",
                                usage_log=usage_log, exchange_factory=LiveExchange)


async def exercise(app):
    async def call(method, **params):
        return await app.dispatch(method, dict(instanceId=app.instance, **params))

    deck = (await call("deck.create", name="Redis"))["id"]
    card = await call("card.create", deckId=deck, front="RDB 保存什么？", back="某一时刻的数据快照")
    doc = await call("document.import", title="AOF", text=NOTE)
    learning = app.tasks.learning
    learning.services.settings = LiveSettings()
    cases = [
        ("批改", "answer.grade", dict(card=card, response="保存当时的数据状态"), 1),
        ("制卡", "cards.generate", dict(documentId=doc["id"], preferred=deck,
                                        instruction="请为 AOF 生成一张带有逐字原文引用的卡片。"), 6),
    ]
    passed = True
    total = 0
    for label, action, options, limit in cases:
        start = monotonic()
        job = learning.prompt(new_id(), action, options)
        run = job.agent.run
        run.max_requests = min(limit, run.max_requests)
        ok = False
        stop = False
        try:
            if action == "answer.grade":
                previews = []
                result = await job.execute(None, lambda _: previews.append(monotonic() - start))
                feedback = result["feedback"]
                ok = feedback["verdict"] == "correct" and feedback["suggestedRating"] == "good"
                detail = "同义回答判对" if ok else "同义回答未判对"
                detail += f"，首段预览 {previews[0]:.2f}s" if previews else "，未观察到预览"
            else:
                await job.execute(lambda *_: None)
                batch = await call("draft.list", documentId=doc["id"])
                cards = batch["cards"]
                ok = (batch["completed"] == 1 and len(cards) == batch["total"] == 1
                      and cards[0]["quote"] in NOTE and "AOF" in (cards[0]["front"] + cards[0]["back"]).upper())
                detail = "1 张草稿，引文匹配" if ok else "未生成符合要求的单张 AOF 草稿"
        except ModelError as error:
            stop = error.status in (401, 402, 403, 429)
            detail = (f"HTTP {error.status}" if type(error.status) is int else
                      {"network": "连接失败", "timeout": "请求超时"}.get(error.reason, "模型响应无效"))
        except asyncio.TimeoutError:
            detail = "任务超时"
        except Failure:
            detail = "内容或引用校验失败"
        total += run.attempts
        passed &= ok
        print(f"{label} {'通过' if ok else '失败'} · {detail} · {run.attempts} 次请求尝试 · "
              f"{monotonic() - start:.2f}s", flush=True)
        if stop:
            if action == "answer.grade":
                print("制卡 跳过 · 请先检查凭据、额度或限流")
            break

    if ((await call("library.list"))["total"] != 1 or any(
            app.store.db.execute(f"SELECT 1 FROM {table} LIMIT 1").fetchone()
            for table in ("review_logs", "practice_logs", "memory_states"))):
        print("失败 · 发生意外入库或学习记录写入")
        return 1
    print(f"合计 {total} 次请求尝试 · 无自动入库或学习记录写入")
    return 0 if passed else 1


async def run():
    with TemporaryDirectory(prefix="remna-live-") as root:
        app = Backend(Path(root))
        app.initialize({"version": 2})
        try:
            return await exercise(app)
        finally:
            await app.tasks.close()
            app.store.db.close()


def main():
    os.umask(0o077)
    if len(sys.argv) != 1:
        print("请直接运行 pnpm test:live，无需传参。")
        return 2
    try:
        if not HELPER.is_file() or subprocess.run(
                [HELPER, "check"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, timeout=10, env={}).returncode:
            print("测试密钥未配置或钥匙串不可用。请本人在 Mac 终端运行 pnpm test:live:setup。未发请求。")
            return 2
        print("DeepSeek Flash · 仅使用临时库和合成材料 · 最多 7 次请求尝试", flush=True)
        return asyncio.run(run())
    except KeyboardInterrupt:
        return 130
    except Exception:
        print("测试未完成，请检查本机测试工具、钥匙串和临时目录。")
        return 1


if __name__ == "__main__":
    sys.exit(main())
