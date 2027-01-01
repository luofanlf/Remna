import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { expect, test, vi } from 'vitest'
import { registerBackend } from './library-ipc'
import type { Session } from './sidecar/session'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, dialog: { showOpenDialog: vi.fn() } }))

const sessionId = randomUUID()
const grantId = randomUUID()
const target = { sessionId, interviewId: sessionId, grantId }
const create = { sessionId, projectId: randomUUID(), projectRevision: 1, action: 'create',
  operationId: randomUUID(), expectedRevision: 0, topic: '分类', model: 'test', base: 'https://example.invalid', deckId: '' }
const command = { ...create, action: 'import', topic: '导入', pairs: [{ question: '谁', answer: '我' }] }
const review = { ...target, taskId: randomUUID(), expectedRevision: 1, method: 'interview', version: 1, action: 'review' }
const next = { ...review, action: 'next' }
const again = { ...target, action: 'again', newInterviewId: randomUUID(), topic: '继续', deckId: '',
  operationId: randomUUID(), expectedRevision: 1 }

function setup() {
  vi.mocked(ipcMain.handle).mockClear()
  const sender = Object.assign(new EventEmitter(), { mainFrame: {} })
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  const client = {
    methods: ['interview.get', 'interview.release'], runTask: vi.fn().mockResolvedValue('ok'),
    request: vi.fn().mockResolvedValue(null).mockResolvedValueOnce({ revision: 1, grantId })
  }
  registerBackend(window as unknown as BrowserWindow, { current: () => client } as unknown as Session, '')
  function invoke(channel: string, ...data: unknown[]) {
    const [, handler] = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === channel)!
    return handler({ sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent, ...data)
  }
  return { client, sender, window, invoke }
}

test('无目录授权只接受对应导入场次的复盘或制卡，过期释放不影响当前授权', async () => {
  const { client, invoke } = setup()
  await expect(invoke('agent:run', review)).rejects.toThrow()
  await invoke('interview:command', command)
  await expect(invoke('agent:steering', target)).rejects.toThrow()
  await expect(invoke('interview:command', again)).rejects.toThrow()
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

test('分类授权允许出题和调整方向，再练后旧场次不能调用或撤销新授权', async () => {
  const { client, invoke } = setup()
  await invoke('interview:command', create)
  await expect(invoke('agent:run', next)).resolves.toBe('ok')
  const state = { revision: 0, active: '', pending: null, nextSection: 1 }
  client.request.mockResolvedValueOnce(state)
  await expect(invoke('agent:steering', target)).resolves.toEqual(state)
  await expect(invoke('agent:steering', { ...target, grantId: randomUUID() })).rejects.toThrow()
  const newTarget = { sessionId, interviewId: again.newInterviewId, grantId: randomUUID() }
  client.request.mockResolvedValueOnce({ revision: 2, grantId: newTarget.grantId })
  await invoke('interview:command', again)
  await expect(invoke('agent:run', next)).rejects.toThrow()
  await expect(invoke('interview:command', again)).rejects.toThrow()
  await invoke('interview:release', target)
  await expect(invoke('agent:run', { ...next, ...newTarget })).resolves.toBe('ok')
  await invoke('interview:release', newTarget)
  await expect(invoke('agent:run', { ...next, ...newTarget })).rejects.toThrow()
  expect(client.request).toHaveBeenLastCalledWith('interview.release', newTarget)
})

test('暂停后需要重新授权，重放旧暂停回执不能撤销新授权', async () => {
  const { client, invoke } = setup()
  await invoke('interview:command', create)
  const pause = { action: 'pause', operationId: randomUUID(), sessionId, interviewId: sessionId, expectedRevision: 1 }
  client.request.mockResolvedValueOnce({ revision: 2 })
  await invoke('interview:command', pause)
  await expect(invoke('agent:run', next)).rejects.toThrow()
  const renewed = { ...next, grantId: randomUUID(), expectedRevision: 3 }
  client.request.mockResolvedValueOnce({ revision: 3, grantId: renewed.grantId }).mockResolvedValueOnce({ revision: 2 })
  await invoke('interview:command', { ...pause, action: 'resume', operationId: randomUUID(), expectedRevision: 2,
    model: create.model, base: create.base, sourceDeckId: randomUUID() })
  await invoke('interview:command', pause)
  await expect(invoke('agent:run', renewed)).resolves.toBe('ok')
})

test('项目只能绑定本窗口选择的句柄，选择目录本身不授予任何会话访问权', async () => {
  const { client, invoke } = setup()
  const folder = { id: randomUUID(), name: 'Remna' }
  const save = { name: '本地', sourceDeckId: randomUUID(), workspaceId: folder.id }
  const project = { name: save.name, sourceDeckId: save.sourceDeckId, workspaceName: folder.name,
    id: create.projectId, revision: 1, sessionCount: 0 }
  client.request.mockReset().mockResolvedValue(null)
  await expect(invoke('interview:saveProject', save)).rejects.toThrow()
  await expect(invoke('interview:command', { ...create, workspaceId: folder.id })).rejects.toThrow()
  expect(client.request).not.toHaveBeenCalled()
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ['/example/Remna'] })
  client.request.mockResolvedValueOnce(folder).mockResolvedValueOnce(project).mockResolvedValueOnce([project])
  await expect(invoke('workspace:select')).resolves.toEqual(folder)
  await expect(invoke('interview:saveProject', save)).resolves.toEqual(project)
  expect(client.request).toHaveBeenLastCalledWith('interview.saveProject', save)
  await expect(invoke('interview:projects')).resolves.toEqual([project])
  await expect(invoke('agent:run', next)).rejects.toThrow()
  await expect(invoke('interview:command', create)).rejects.toThrow()
  await expect(invoke('interview:command', command)).rejects.toThrow()
  client.request.mockResolvedValueOnce({ revision: 1, grantId })
  await invoke('interview:command', { ...create, workspaceId: folder.id })
  await expect(invoke('agent:run', next)).resolves.toBe('ok')
  await expect(invoke('agent:run', { ...next, sessionId: randomUUID() })).rejects.toThrow()
  await invoke('workspace:release', folder.id)
  await expect(invoke('agent:run', next)).rejects.toThrow()
  await expect(invoke('interview:saveProject', save)).rejects.toThrow()
  const remove = { id: project.id, expectedRevision: 1 }
  await invoke('interview:deleteProject', remove)
  expect(client.request).toHaveBeenLastCalledWith('interview.deleteProject', remove)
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
