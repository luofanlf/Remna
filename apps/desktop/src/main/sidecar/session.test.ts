import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { startBackend } from './backend'
import { libraryAction, practiceQueue } from './library'
import { backendSession } from './session'
import { agentCommand } from './transport'

const command = process.env.REMNA_TEST_BACKEND
  ? { file: process.env.REMNA_TEST_BACKEND, args: [] } : agentCommand(false, process.cwd())
let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'remna-session-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

test.each([true, false])('确认时中断只对账不补写，是否已经提交 %s', async committed => {
  const states: string[] = []
  const calls: string[] = []
  const launch = vi.fn(async () => {
    const client = await startBackend(command, dir)
    const send = client.request
    client.request = async (method, params, timeout) => {
      calls.push(method)
      // Drop the acknowledgement after SQLite commits, or stop before sending the write.
      if (method === 'review.confirm') {
        if (committed) await send(method, params, timeout)
        await client.close()
        throw new Error('Disconnected')
      }
      return send(method, params, timeout)
    }
    return client
  })
  const session = await backendSession(launch, state => states.push(state))
  try {
    const client = session.current()
    const deck = await libraryAction(session, client, { op: 'createDeck', name: '测试' })
    const deckId = deck.decks[0].id
    const library = await libraryAction(session, client, { op: 'addCard', deckId, front: '问题', back: '答案' })
    const { id, revision } = library.cards[0]
    expect(library.review).toEqual([id])
    expect(await practiceQueue(client, deckId)).toEqual([id])
    const { attempt } = await client.request('review.preview', { id, revision }) as { attempt: string }
    const result = libraryAction(session, client, { op: 'rate', attempt, grade: 3 })
    if (committed) expect((await result).review).toEqual([])
    else await expect(result).rejects.toThrow('重新翻面')
    expect(calls.filter(method => method === 'review.confirm' || method === 'study.receipt'))
      .toEqual(['review.confirm', 'study.receipt'])
    expect(states).toEqual(['restarting', 'ready'])
    const second = session.current()
    expect(second.instanceId).not.toBe(client.instanceId)
    await second.close()
    expect(states).toEqual(['restarting', 'ready', 'offline'])
    expect(() => session.current()).toThrow('未就绪')
    expect(launch).toHaveBeenCalledTimes(2)
  } finally { await session.close() }
})

test('正常关闭不触发重启，按 Python 页大小完整读取卡库和复习顺序', async () => {
  const notify = vi.fn()
  const session = await backendSession(() => startBackend(command, dir), notify)
  try {
    const client = session.current()
    const { id } = await client.request('deck.create', { name: '测试' }) as { id: string }
    for (let index = 0; index < 101; index++) {
      await client.request('card.create', { deckId: id, front: '问题' + index, back: '答案' })
    }
    const library = await libraryAction(session, client, { op: 'list' })
    expect(library.cards).toHaveLength(101)
    expect(library.review).toEqual(library.cards.map(card => card.id).sort())
    expect(library.decks[0]).toMatchObject({ due: 101, total: 101 })
  } finally { await session.close() }
  expect(notify).not.toHaveBeenCalled()
})

test('大批量草稿经文件交接，业务拒绝后清理中转且保留原进程', async () => {
  const session = await backendSession(() => startBackend(command, dir), vi.fn())
  try {
    const client = session.current()
    const cards = Array.from({ length: 80 }, () => ({
      id: randomUUID(), category: '测试', front: '问题', back: '答'.repeat(20_000)
    }))
    const action = { op: 'accept', documentId: 'a'.repeat(64), cards }
    expect(Buffer.byteLength(JSON.stringify(action))).toBeGreaterThan(4 * 1024 * 1024)
    await expect(client.acceptDrafts({ documentId: action.documentId, cards })).rejects.toMatchObject({ code: -32004 })
    await expect(libraryAction(session, client, action)).rejects.toMatchObject({
      code: 'state', message: expect.stringContaining('重新查重')
    })
    const check = { documentId: action.documentId, cards: Array.from({ length: 360 }, () =>
      ({ id: randomUUID(), category: '测试', front: '问'.repeat(4000) })) }
    expect(Buffer.byteLength(JSON.stringify(check))).toBeGreaterThan(4 * 1024 * 1024)
    await expect(client.checkDrafts(check)).rejects.toMatchObject({ code: -32004 })
    expect((await readdir(join(dir, '.remna-transfer'))).filter(name => name.endsWith('.upload'))).toEqual([])
    expect(await session.current().health()).toEqual({ instanceId: client.instanceId, status: 'ready' })
  } finally { await session.close() }
})
