import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { expect, test, vi } from 'vitest'
import { registerBackend } from './library-ipc'
import type { Session } from './sidecar/session'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, dialog: {} }))

const sessionId = randomUUID()
const grantId = randomUUID()
const target = { sessionId, interviewId: sessionId, grantId }
const command = { sessionId, action: 'import', operationId: randomUUID(), expectedRevision: 0, topic: '导入',
  model: 'test', base: 'https://example.invalid', deckId: randomUUID(), pairs: [{ question: '谁', answer: '我' }] }
const review = { ...target, taskId: randomUUID(), expectedRevision: 1, method: 'interview', version: 1, action: 'review' }

function setup() {
  vi.mocked(ipcMain.handle).mockClear()
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} })
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const client = {
    methods: ['interview.get', 'interview.release'], runTask: vi.fn().mockResolvedValue('ok'),
    request: vi.fn().mockResolvedValue(null).mockResolvedValueOnce({ revision: 1, grantId })
  }
  registerBackend(window as unknown as BrowserWindow, { current: () => client } as unknown as Session, '')
  function invoke(channel: string, data: unknown) {
    const [, handler] = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)!
    return handler({ sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent, data)
  }
  return { client, sender, window, invoke }
}

test('无目录授权只接受对应导入场次的复盘或制卡，过期释放不影响当前授权', async () => {
  const { client, invoke } = setup()
  await expect(invoke('agent:run', review)).rejects.toThrow()
  await invoke('interview:command', command)
  for (const extra of [{ action: 'next' }, { sessionId: randomUUID() },
    { interviewId: randomUUID() }, { grantId: randomUUID() }]) {
    await expect(invoke('agent:run', { ...review, ...extra })).rejects.toThrow()
  }
  await invoke('interview:release', { ...target, grantId: randomUUID() })
  await expect(invoke('agent:run', review)).resolves.toBe('ok')
  await expect(invoke('agent:run', { ...review, taskId: randomUUID(), action: 'cards',
    reportId: randomUUID(), reportVersion: 1, pointIds: ['p1'] })).resolves.toBe('ok')
  await invoke('interview:release', target)
  await expect(invoke('agent:run', review)).rejects.toThrow()
  expect(client.request).toHaveBeenCalledTimes(2)
  expect(client.request).toHaveBeenLastCalledWith('interview.release', target)
  expect(client.runTask).toHaveBeenCalledTimes(2)
})

test('窗口关闭时释放独立授权，渲染进程退出后才到达的授权也要释放', async () => {
  const first = setup()
  await first.invoke('interview:command', command)
  first.window.emit('closed')
  expect(first.client.request).toHaveBeenLastCalledWith('interview.release', target)

  const second = setup()
  const pending = second.invoke('interview:command', command)
  second.sender.emit('render-process-gone')
  await expect(pending).rejects.toThrow('窗口已失效')
  expect(second.client.request).toHaveBeenLastCalledWith('interview.release', target)
  await expect(second.invoke('agent:run', review)).rejects.toThrow()
})
