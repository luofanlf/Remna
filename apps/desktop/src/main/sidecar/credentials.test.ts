import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { startBackend } from './backend'
import { attachCredentials } from './credentials'
import { agentCommand } from './transport'

const command = process.env.REMNA_TEST_BACKEND
  ? { file: process.env.REMNA_TEST_BACKEND, args: [] } : agentCommand(false, process.cwd())
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (key: string) => Buffer.from(key).reverse(),
  decryptString: vi.fn((value: Buffer) => value.reverse().toString())
}
const endpoint = { base: 'https://example.invalid', model: 'test' }
let dataDir: string
let file: string
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'remna-native-'))
  file = join(dataDir, 'text-model.json')
  storage.decryptString.mockClear()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dataDir, { recursive: true, force: true })
})

test('真实 Python 子进程通过 fd3 交接密钥，沿用原格式并隔离两种服务', async () => {
  const backend = await startBackend(command, dataDir, undefined, storage)
  try {
    expect(await backend.settings('text')).toEqual({ base: '', model: '', hasKey: false })
    const update = { ...endpoint, base: endpoint.base + '/', key: 'example-secret' }
    await expect(backend.request('settings.save', { kind: 'text', ...update })).rejects.toThrow('明文')
    expect(await backend.configure('text', update)).toEqual({ ...endpoint, hasKey: true })
    const stored = await readFile(file, 'utf8')
    expect(stored).not.toContain(update.key)
    expect(JSON.parse(stored)).toEqual({ ...endpoint, encrypted: storage.encryptString(update.key).toString('base64') })
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await backend.settings('speech')).hasKey).toBe(false)
    expect((await backend.configure('text', { ...endpoint, model: 'other' })).hasKey).toBe(true)
    const other = { ...endpoint, base: 'https://other.invalid' }
    await expect(backend.configure('text', other)).rejects.toThrow()
    expect((await backend.configure('text', { ...other, key: '' })).hasKey).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(other)
    expect(storage.decryptString).not.toHaveBeenCalled()
  } finally { await backend.close() }
})

test('旧版设置可读，解密失败时禁止外发，仍可离线翻面和自评', async () => {
  await (await startBackend(command, dataDir, undefined, storage)).close()
  const encrypted = storage.encryptString('old-test-value').toString('base64')
  const server = createServer((_req, res) => { res.writeHead(500).end() })
  const received = vi.fn()
  server.on('request', received)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const target = server.address()
    if (!target || typeof target === 'string') throw new Error('回环服务未就绪')
    const old = { base: 'http://127.0.0.1:' + target.port, model: 'old' }
    await writeFile(file, JSON.stringify({ ...old, encrypted }), { mode: 0o600 })
    const backend = await startBackend(command, dataDir, undefined, {
      ...storage, decryptString: () => { throw new Error('private keychain detail') }
    })
    try {
      expect(await backend.settings('text')).toEqual({ ...old, hasKey: true })
      await expect(backend.probe(old)).rejects.toMatchObject({ code: -32010, message: '本地后端拒绝了请求' })
      const deck = await backend.request('deck.create', { name: '本地' }) as { id: string }
      const card = await backend.request('card.create', {
        deckId: deck.id, front: '本地问题', back: '参考答案'
      }) as { id: string; revision: number }
      const result = await backend.runTask({
        version: 1, taskId: randomUUID(), method: 'answer.grade', card, response: '我的回答'
      })
      expect(result).toMatchObject({ type: 'failed', code: 'model' })
      expect(received).not.toHaveBeenCalled()
      expect(await backend.request('card.answer', card)).toBe('参考答案')
      const preview = await backend.request('review.preview', card) as { attempt: string }
      expect(await backend.request('review.confirm', { attempt: preview.attempt, grade: 3 }))
        .toEqual({ replayed: false })
    } finally { await backend.close() }
  } finally { server.closeAllConnections(); server.close() }
})

test('凭据文件为链接时拒绝读写且不改动链接目标', async () => {
  const backend = await startBackend(command, dataDir, undefined, storage)
  try {
    const target = join(dataDir, 'unrelated.json')
    await writeFile(target, JSON.stringify(endpoint))
    await symlink(target, file)
    await expect(backend.settings('text')).rejects.toMatchObject({ code: -32010 })
    await expect(backend.configure('text', { ...endpoint, key: 'new-value' })).rejects.toThrow('凭据')
    expect(await readFile(target, 'utf8')).toEqual(JSON.stringify(endpoint))
    expect(storage.decryptString).not.toHaveBeenCalled()
  } finally { await backend.close() }
})

test('私有通道绑定实例、配置版本、地址、用途和时效，拒绝重放', async () => {
  const [client, server] = duplexPair()
  try {
    const instanceId = randomUUID()
    const adapter = attachCredentials(client, dataDir, instanceId, storage)
    const send = async (msg: object) => {
      const response = once(server, 'data')
      server.write(JSON.stringify({ id: randomUUID(), instanceId, kind: 'text', ...msg }) + '\n')
      return JSON.parse((await response)[0].toString())
    }
    const { version } = (await send({ op: 'read' })).result
    const prepare = () => ({
      ...adapter.prepare('text', 'probe', { ...endpoint, key: 'one-time' }),
      version, purpose: 'probe', op: 'resolve'
    })
    const valid = prepare()
    expect((await send(valid)).result).toEqual({ key: 'one-time' })
    expect((await send(valid)).error).toBe(true)
    for (const change of [{ instanceId: 'other' }, { model: 'other' }, { kind: 'speech' },
      { base: 'https://other.invalid' }, { purpose: 'save', op: 'save' }, { version: 'other' }]) {
      expect((await send({ ...prepare(), ...change })).error).toBe(true)
    }
    const expired = prepare()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000)
    expect((await send(expired)).error).toBe(true)
    const stale = prepare()
    await writeFile(file, JSON.stringify(endpoint))
    expect((await send(stale)).error).toBe(true)
    for (const base of ['https://user@host', 'https://host?q', 'https://host#x', 'https://host\\x']) {
      expect(() => adapter.prepare('text', 'save', { ...endpoint, base })).toThrow('凭据')
    }
  } finally { client.destroy(); server.destroy() }
})

test('本机模型验证三次探测仅解密一次、语音分块和取消后继续使用', async () => {
  const backend = await startBackend(command, dataDir, undefined, storage)
  const audio = Buffer.alloc(512 * 1024 + 1, 0x61)
  const headers: (string | undefined)[] = []
  let received = false
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    headers.push(req.headers.authorization)
    if (req.url === '/audio/transcriptions') {
      received = body.includes(audio)
      return res.end(JSON.stringify({ text: '测试回答' }))
    }
    if (req.url !== '/chat/completions') return res.writeHead(404).end()
    const input = JSON.parse(body.toString())
    if (input.model === 'stall') return
    const message = input.tools
      ? { tool_calls: [{ function: { name: 'ping' } }] } : { content: '{"ok":true}' }
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('未监听回环地址')
    const target = { base: 'http://127.0.0.1:' + address.port, model: 'local' }
    await backend.configure('text', { ...target, key: 'mock-text' })
    expect(await backend.probe(target)).toEqual({ chat: true, json: true, tools: true })
    expect(storage.decryptString).toHaveBeenCalledTimes(1)
    expect(headers).toEqual(Array(3).fill('Bearer mock-text'))
    await backend.configure('speech', { ...target, key: 'mock-speech' })
    expect(await backend.transcribe(audio)).toBe('测试回答')
    expect(received).toBe(true)
    expect(headers.at(-1)).toBe('Bearer mock-speech')
    const requestId = randomUUID()
    const started = once(server, 'request')
    const cancelled = expect(backend.probe({ ...target, model: 'stall', key: 'temporary' }, requestId))
      .rejects.toMatchObject({ code: -32013 })
    await started
    await backend.cancel(requestId)
    await cancelled
    expect(headers.at(-1)).toBe('Bearer temporary')
    expect((await backend.settings('text')).model).toBe('local')
    expect(await backend.probe(target)).toEqual({ chat: true, json: true, tools: true })
    expect(headers.at(-1)).toBe('Bearer mock-text')
  } finally {
    server.closeAllConnections()
    server.close()
    await backend.close()
  }
}, 15_000)
