import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { BackendRpcError, startBackend } from './backend'
import { agentCommand } from './transport'

const command = agentCommand(false, process.cwd())
let dataDir: string
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'remna v2 测试 ')) })
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }) })

test('真实后端在独立目录启动、并发健康检查、退出后重新握手', async () => {
  const first = await startBackend(command, dataDir)
  try {
    const expected = { instanceId: first.instanceId, status: 'ready' }
    expect(await Promise.all([first.health(), first.health()])).toEqual([expected, expected])
    await expect(first.request('health', { instanceId: 'other' })).rejects.toThrow('实例')
    await expect(first.request('model.complete')).rejects.toThrow('不支持')
    await expect(first.request('health', { unexpected: true })).rejects.toMatchObject({ code: -32602 })
    expect(await first.health()).toEqual(expected)
  } finally {
    await Promise.all([first.close(), first.close()])
  }
  const second = await startBackend(command, dataDir)
  try {
    expect(second.instanceId).not.toBe(first.instanceId)
    await expect(first.health()).rejects.toThrow('关闭')
    expect(await second.health()).toEqual({ instanceId: second.instanceId, status: 'ready' })
  } finally {
    await second.close()
  }
})

test('超过 RPC 单帧的资料通过临时文件导入，完成或失败后均清除', async () => {
  const backend = await startBackend(command, dataDir)
  const uploads = async () => (await readdir(join(dataDir, 'migration-v2'))).filter(name => name.endsWith('.upload'))
  try {
    const text = '资料'.repeat(800_000)
    const data = Buffer.from(text)
    expect(data.length).toBeGreaterThan(4 * 1024 * 1024)
    await expect(backend.request('document.import', { title: '资料', text })).rejects.toThrow('文件导入')
    const result = await backend.importDocument('资料', data, 'md')
    expect(result).toMatchObject({ existing: false, requiresConfirmation: false, total: 422 })
    expect(await backend.importDocument('资料', data, 'txt')).toMatchObject({ existing: true })
    expect(await uploads()).toEqual([])
    await expect(backend.importDocument('异常', Buffer.from([0xff]), 'txt')).rejects.toThrow()
    expect(await uploads()).toEqual([])
  } finally { await backend.close() }
  // A stopped backend cannot consume the file. The client must still remove it.
  await expect(backend.importDocument('退出', Buffer.from('资料'), 'txt')).rejects.toThrow('关闭')
  expect(await uploads()).toEqual([])
}, 15_000)

function helper(script: string) {
  return { file: command.file, args: ['-I', '-B', '-S', '-c', `
import json
def respond(message, **fields):
    print(json.dumps(dict(jsonrpc="2.0", id=message["id"], **fields)), flush=True)
init = json.loads(input())
hello = dict(version=2, instanceId="one", methods=["health", "shutdown"], maxFrame=4194304, status="ready")
${script}
`] }
}

test('拒绝旧协议、非就绪状态、能力缺失和握手超时', async () => {
  await expect(startBackend(command, 'relative')).rejects.toThrow('绝对')
  for (const change of ['version=1', 'status="starting"', 'methods=["health"]', 'maxFrame=100']) {
    await expect(startBackend(helper(`respond(init, result=dict(hello, ${change}))\ninput()`), dataDir))
      .rejects.toThrow('不兼容')
  }
  await expect(startBackend(helper('import time; time.sleep(30)'), dataDir, 100)).rejects.toThrow('超时')
})

test('业务拒绝只透出错误码，错实例响应断开连接', async () => {
  const backend = await startBackend(helper(`
respond(init, result=hello)
request = json.loads(input())
assert request["params"] == {"instanceId": "one"}
respond(request, error=dict(code=-32001, message="secret"))
respond(json.loads(input()), result=dict(instanceId="old", status="ready"))
input()
`), dataDir)
  try {
    const failure = await backend.health().catch(error => error)
    expect(failure).toBeInstanceOf(BackendRpcError)
    expect(failure).toMatchObject({ code: -32001, message: '本地后端拒绝了请求' })
    await expect(backend.health()).rejects.toThrow('不匹配')
    await expect(backend.health()).rejects.toThrow('关闭')
  } finally {
    await backend.close()
  }
})
