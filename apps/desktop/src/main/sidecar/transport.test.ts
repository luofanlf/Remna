import { expect, test } from 'vitest'
import { agentCommand, createSidecar } from './transport'

const command = agentCommand(false, process.cwd())

test('并发首次握手复用同一子进程，未知方法被拒绝', async () => {
  const client = createSidecar(command)
  try {
    const [a, b] = await Promise.all([client.start(), client.start()])
    expect(a.request).toBe(b.request)
    await expect(a.request('unknown', {}, 1000)).rejects.toThrow()
  } finally {
    await client.close()
  }
  await expect(client.start()).rejects.toThrow()
})

test('拒绝握手版本不符的进程', async () => {
  const client = createSidecar({ file: command.file, args: ['-I', '-c', `
import json
m = json.loads(input())
print(json.dumps(dict(jsonrpc="2.0", id=m["id"], result=dict(version=2, methods=[]))), flush=True)
input()
`] })
  await expect(client.start()).rejects.toThrow('版本')
  await client.close()
})

test('握手超时清理进程，取消等待者无需等待超时', async () => {
  const client = createSidecar({ file: command.file, args: ['-I', '-c', 'import time; time.sleep(30)'] })
  const controller = new AbortController()
  const start = client.start(controller.signal)
  const other = client.start()
  controller.abort()
  await expect(start).rejects.toThrow()
  await expect(other).rejects.toThrow('超时')
  await client.close()
}, 8000)

test('进程退出撤销授权，不重放请求，下次调用重启', async () => {
  const client = createSidecar({ file: command.file, args: ['-I', '-c', `
import json
m = json.loads(input())
print(json.dumps(dict(jsonrpc="2.0", id=m["id"], result=dict(version=1, methods=[]))), flush=True)
rpc = json.loads(input())
print(json.dumps(dict(jsonrpc="2.0", id="1", method="model.complete", params=rpc["params"])), flush=True)
`] })
  try {
    const session = await client.start()
    const requests: AbortSignal[] = []
    await expect(session.request('answer.grade', {}, 1000, {
      taskId: crypto.randomUUID(), signal: new AbortController().signal,
      reverse: async (_, __, signal) => {
        requests.push(signal)
        return new Promise(resolve => signal.addEventListener('abort', () => resolve(null)))
      }
    })).rejects.toThrow('中断')
    expect(requests).toHaveLength(1)
    expect(requests[0].aborted).toBe(true)
    expect((await client.start()).request).not.toBe(session.request)
  } finally {
    await client.close()
  }
})
