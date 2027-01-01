import { contextBridge, ipcRenderer } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'
import baseline from '../../../../tests/fixtures/m7/client.json'
import { taskSchema } from '../shared/tasks'
import './index'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    contextBridge: { exposeInMainWorld: vi.fn() },
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: vi.fn() })
  }
})

type Client = Window['remna']
const [[name, client]] = vi.mocked(contextBridge.exposeInMainWorld).mock.calls as [string, Client][]
const invoke = vi.mocked(ipcRenderer.invoke)
const generate = taskSchema.parse(baseline.generate)
const grade = taskSchema.parse(baseline.grade)
const { updateChannel } = baseline
beforeEach(() => { invoke.mockReset() })

test('桌面只暴露约定入口，逐项核对 IPC 渠道、参数和返回值', async () => {
  const { card } = baseline.grade
  const { documentId } = baseline.generate
  const endpoint = { base: 'https://example.invalid/v1', model: 'test' }
  const channels = { ...baseline.channels, interviews: 'interview:list', interview: 'interview:get',
    interviewProjects: 'interview:projects', saveInterviewProject: 'interview:saveProject',
    deleteInterviewProject: 'interview:deleteProject',
    releaseInterview: 'interview:release',
    followUp: 'agent:followUp', followUpStatus: 'agent:followUpStatus', checkDrafts: 'draft:check',
    interviewCommand: 'interview:command', interviewEvidence: 'interview:evidence', interviewSource: 'interview:citation', selectWorkspace: 'workspace:select',
    releaseWorkspace: 'workspace:release', steering: 'agent:steering', steer: 'agent:steer' }
  const target = { taskId: generate.taskId, documentId }
  const interview = { sessionId: grade.taskId, interviewId: generate.taskId }
  type Channel = keyof typeof channels
  const calls: { [K in Channel]: Parameters<Client[K]> } = {
    interviewProjects: [], saveInterviewProject: [{ name: 'Remna', sourceDeckId: card.id }],
    deleteInterviewProject: [{ id: card.id, expectedRevision: 1 }],
    interviews: [0], interview: [interview], releaseInterview: [{ ...interview, grantId: grade.taskId }],
    interviewCommand: [{ action: 'pause', ...interview, operationId: generate.taskId, expectedRevision: 2 }],
    interviewEvidence: [{ ...interview, evidenceId: 'e1' }], interviewSource: [card],
    selectWorkspace: [], releaseWorkspace: [grade.taskId],
    steering: [target], steer: [{ ...target, operationId: grade.taskId, expectedRevision: 1, instruction: null }],
    followUp: [{ ...target, operationId: grade.taskId, expectedRevision: 0, action: 'checkDuplicates' }],
    followUpStatus: [{ ...target, childTaskId: grade.taskId }], checkDrafts: [{ ...interview, batchId: card.id }],
    backup: [false], batch: [documentId], runTask: [generate], cancelTask: [generate.taskId],
    citation: [card.id], importDocument: ['笔记', new Uint8Array([1, 2]), 'txt', documentId],
    document: [documentId], documents: [], transcribe: [new Uint8Array([1, 2]), grade.taskId],
    cancelTranscription: [grade.taskId], practiceQueue: [null],
    settings: ['text'], configure: ['speech', endpoint], probe: [endpoint],
    library: [{ op: 'list' }], preview: [card], answer: [card]
  }
  expect(contextBridge.exposeInMainWorld).toHaveBeenCalledTimes(1)
  expect(name).toBe('remna')
  expect(Object.keys(client).sort()).toEqual([...Object.keys(channels), 'onBackendState'].sort())
  for (const method of Object.keys(calls) as Channel[]) {
    const args = calls[method]
    const reply = { method }
    invoke.mockResolvedValueOnce(reply)
    const result = Reflect.apply(client[method], client, args)
    expect(ipcRenderer.listenerCount(updateChannel)).toBe(0)
    expect(await result).toEqual(reply)
    expect(invoke).toHaveBeenLastCalledWith(channels[method], ...args)
  }
  expect(invoke).toHaveBeenCalledTimes(Object.keys(calls).length)
})

test('断线通知可解除订阅', () => {
  const state = vi.fn()
  const off = client.onBackendState(state)
  ipcRenderer.emit(baseline.stateChannel, {}, 'restarting')
  off()
  ipcRenderer.emit(baseline.stateChannel, {}, 'offline')
  expect(state.mock.calls).toEqual([['restarting']])
  expect(ipcRenderer.listenerCount(baseline.stateChannel)).toBe(0)
})

test('并发制卡和批改按版本及任务编号隔离，取消后只释放对应订阅', async () => {
  const cards = vi.fn()
  const feedback = vi.fn()
  const cancelled = { version: 1, taskId: grade.taskId, type: 'cancelled' }
  const completed = { version: 1, taskId: generate.taskId, type: 'completed', method: generate.method }
  let finish!: () => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(completed) }))
    .mockResolvedValueOnce(cancelled)
  const pending = client.runTask(generate, cards)
  const grading = client.runTask(grade, feedback)
  const started = { version: 1, taskId: grade.taskId, type: 'started', method: grade.method }
  const progress = { version: 1, taskId: generate.taskId, type: 'progress', method: generate.method,
    completed: 1, total: 2 }
  ipcRenderer.emit(updateChannel, {}, { ...started, version: 2 })
  ipcRenderer.emit(updateChannel, {}, started)
  await client.cancelTask(grade.taskId)
  expect(invoke).toHaveBeenLastCalledWith('agent:cancel', grade.taskId)
  expect(await grading).toEqual(cancelled)
  expect(ipcRenderer.listenerCount(updateChannel)).toBe(1)
  ipcRenderer.emit(updateChannel, {}, started)
  ipcRenderer.emit(updateChannel, {}, progress)
  finish()
  expect(await pending).toEqual(completed)
  expect(ipcRenderer.listenerCount(updateChannel)).toBe(0)
  ipcRenderer.emit(updateChannel, {}, progress)
  expect(cards.mock.calls).toEqual([[progress]])
  expect(feedback.mock.calls).toEqual([[started]])
})

test('任务失败或 IPC 直接拒绝时也清理进度订阅', async () => {
  const failure = { version: 1, taskId: generate.taskId, type: 'failed', code: 'state', message: '资料不存在' }
  invoke.mockResolvedValueOnce(failure).mockRejectedValueOnce(new Error('窗口已失效'))
  expect(await client.runTask(generate, vi.fn())).toEqual(failure)
  expect(ipcRenderer.listenerCount(updateChannel)).toBe(0)
  await expect(client.runTask(grade, vi.fn())).rejects.toThrow('窗口已失效')
  expect(ipcRenderer.listenerCount(updateChannel)).toBe(0)
})
