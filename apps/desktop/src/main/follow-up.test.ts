import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'
import { duplicateCheck, duplicateResult, followUpCommand, followUpQuery } from '../shared/follow-up'
import type { Session } from './sidecar/session'
import { registerBackend } from './library-ipc'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, dialog: {} }))
beforeEach(() => vi.mocked(ipcMain.handle).mockClear())

const target = { taskId: randomUUID(), documentId: 'a'.repeat(64) }
const interview = { sessionId: randomUUID(), interviewId: randomUUID() }
const command = { operationId: randomUUID(), expectedRevision: 0, action: 'checkDuplicates' }
const childTaskId = randomUUID()
const query = { ...target, childTaskId }
const completed = { status: 'completed', checked: 1, batchId: null,
  matches: [{ id: randomUUID(), duplicates: ['数据库'] }] }

test('查重仅接受明确生成目标、固定动作与本机草稿引用，拒绝跨域和多余字段', () => {
  for (const scope of [target, { ...interview, taskId: randomUUID(), grantId: randomUUID() }]) {
    const request = { ...scope, ...command }
    expect(followUpCommand.parse(request)).toEqual(request)
    expect(followUpCommand.parse({ ...request, action: null }).action).toBeNull()
    for (const extra of [{ action: 'save_drafts' }, { prompt: '改写问题' }, { operationId: '' },
      { expectedRevision: -1 }, { taskId: undefined }, { childTaskId }]) {
      expect(followUpCommand.safeParse({ ...request, ...extra }).success).toBe(false)
    }
    expect(followUpQuery.safeParse({ ...scope, childTaskId }).success).toBe(true)
    expect(followUpQuery.safeParse({ ...scope, childTaskId, ...command }).success).toBe(false)
  }
  expect(followUpCommand.safeParse({ ...target, ...interview, ...command }).success).toBe(false)
  const batch = { ...interview, batchId: randomUUID() }
  expect(duplicateCheck.parse(batch)).toEqual(batch)
  const card = { id: randomUUID(), front: 'AOF', category: '数据库' }
  const doc = { documentId: target.documentId, cards: [card] }
  expect(duplicateCheck.parse(doc)).toEqual(doc)
  for (const data of [{ ...batch, cards: [card] }, { ...doc, cards: [] }, { ...doc, token: 'file' },
    { ...doc, cards: [{ ...card, back: '答案' }] }, { ...doc, cards: [{ ...card, front: ' ' }] }]) {
    expect(duplicateCheck.safeParse(data).success).toBe(false)
  }
  expect(duplicateResult.parse(completed)).toEqual(completed)
  for (const extra of [{ status: 'running' }, { checked: 0 }, { checked: 2, matches: [...completed.matches, ...completed.matches] },
    { matches: [{ ...completed.matches[0], front: '不应回传' }] }]) {
    expect(duplicateResult.safeParse({ ...completed, ...extra }).success).toBe(false)
  }
})

function channel() {
  let finish!: () => void
  const running = new Promise<void>(resolve => { finish = resolve })
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} })
  const window = { webContents: sender, isDestroyed: () => false, once: vi.fn() }
  const client = { request: vi.fn(), runTask: () => running, cancelTask: vi.fn().mockResolvedValue(null) }
  registerBackend(window as unknown as BrowserWindow, { current: () => client } as unknown as Session, '')
  function invoke(name: string, data: unknown, frame = sender.mainFrame) {
    const [, handler] = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === 'agent:' + name)!
    return handler({ sender, senderFrame: frame } as unknown as IpcMainInvokeEvent, data)
  }
  const parent = invoke('run', { ...target, version: 1, method: 'cards.generate', preferred: '', instruction: '' })
  return { client, invoke, sender, complete: () => { finish(); return parent } }
}

test('父任务成功后按原预约读取一次结果，不能串任务或重复消费', async () => {
  const { client, invoke, complete } = channel()
  client.request.mockResolvedValueOnce({ revision: 1, childTaskId }).mockResolvedValueOnce(completed)
  const request = { ...target, ...command }
  await expect(invoke('followUp', request, {})).rejects.toThrow('窗口已失效')
  await invoke('followUp', request)
  await complete()
  await expect(invoke('followUp', request)).rejects.toThrow('生成已结束')
  await expect(invoke('followUpStatus', { ...query, childTaskId: randomUUID() })).rejects.toThrow()
  await expect(invoke('followUpStatus', query)).resolves.toEqual(completed)
  await expect(invoke('followUpStatus', query)).rejects.toThrow()
  expect(client.request.mock.calls).toEqual([['task.followUp', request], ['task.followUpStatus', query]])
})

test('撤销后重放旧回执不能恢复查重预约', async () => {
  const { client, invoke, complete } = channel()
  const receipt = { revision: 1, childTaskId }
  client.request.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ revision: 2, childTaskId: null })
    .mockResolvedValueOnce(receipt)
  const request = { ...target, ...command }
  await invoke('followUp', request)
  await invoke('followUp', { ...request, expectedRevision: 1, operationId: randomUUID(), action: null })
  await expect(invoke('followUp', request)).resolves.toEqual(receipt)
  await expect(invoke('followUpStatus', query)).rejects.toThrow('查重任务已结束')
  expect(client.request).toHaveBeenCalledTimes(3)
  await complete()
})

test('单独取消只命中已登记的查重子任务，窗口销毁时丢弃迟到的预约', async () => {
  const { client, invoke, sender, complete } = channel()
  const receipt = { revision: 1, childTaskId }
  client.request.mockResolvedValueOnce(receipt)
  await invoke('followUp', { ...target, ...command })
  await invoke('cancel', randomUUID())
  await invoke('cancel', childTaskId)
  expect(client.cancelTask.mock.calls).toEqual([[childTaskId]])
  await expect(invoke('followUpStatus', query)).rejects.toThrow()
  const next = randomUUID()
  client.request.mockResolvedValueOnce({ revision: 2, childTaskId: next })
  const late = invoke('followUp', { ...target, ...command, expectedRevision: 1, operationId: randomUUID() })
  sender.emit('render-process-gone')
  await expect(late).rejects.toThrow('窗口已失效')
  expect(client.cancelTask.mock.calls).toEqual([[childTaskId], [target.taskId], [next]])
  await complete()
})
