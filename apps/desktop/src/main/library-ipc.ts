import { randomUUID } from 'node:crypto'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { z } from 'zod'
import { settingsReadErrors } from '../shared/ai'
import { deleteInterviewProject, evidenceRequest, interviewCitation, interviewCommand, interviewEvidence, interviewGet,
  interviewList, interviewProject, interviewReceipt, interviewRelease, interviewSnapshot, interviewSummary,
  saveInterviewProject, type InterviewRelease } from '../shared/interview'
import { reference } from '../shared/library'
import { steeringCommand, steeringState, steeringTarget, taskSchema } from '../shared/tasks'
import { duplicateCheck, duplicateResult, followUpCommand, followUpQuery, followUpReceipt } from '../shared/follow-up'
import { TaskError } from './task-error'
import { BackendRpcError, type Backend } from './sidecar/backend'
import { backup } from './sidecar/backup'
import { batch, conflict, document, documentId, documents, expired, libraryAction, practiceQueue } from './sidecar/library'
import type { Session } from './sidecar/session'

const kind = z.enum(['text', 'speech'])
const update = z.strictObject({ stream: z.boolean().optional(), base: z.string().max(2048), model: z.string().max(150), key: z.string().max(4096).optional() })
const format = z.enum(['txt', 'md', 'markdown', 'pdf'])
const noText = '未提取到文字，请使用文本型 PDF 或粘贴内容'

function description(channel: string, error: unknown) {
  if (channel === 'settings') {
    if (error instanceof BackendRpcError) {
      if (error.code === -32010) return settingsReadErrors.file
      if (error.code === -32014) return settingsReadErrors.timeout
      if (error.code === -32015) return settingsReadErrors.disconnected
    }
    return settingsReadErrors.unavailable
  }
  if (error instanceof TaskError) return error.message
  if (error instanceof BackendRpcError) {
    if (error.code === -32004) {
      if (channel === 'configure' || channel === 'probe') return '更换地址后，请更换或删除已保存的 API Key'
      if (channel === 'interview:deleteProject') return '仅可删除空项目，请刷新项目后重试'
      if (channel.startsWith('interview:')) return '面试或分类已变化，请核对项目、模型服务和最新记录'
      if (channel === 'preview') return expired
      if (channel === 'answer') return conflict
    }
    if (error.code === -32010) return '凭据不可用，请检查服务设置'
    if (error.code === -32011) return '无法连接模型服务'
    if (error.code === -32012) return '服务响应超时'
    if (error.code === -32013) return '操作已取消'
    if (error.code === -32014) return '本地凭据操作超时，请稍后重新打开设置核对'
    if (error.code === -32015) return settingsReadErrors.disconnected
    if (channel === 'importDocument' && error.code === -32602) return noText
  }
  if (channel === 'backup') return '备份操作未完成，请检查备份文件及磁盘空间'
  return '操作未完成，请检查输入内容或刷新后重试'
}

export function registerBackend(window: BrowserWindow, session: Session, dataDir: string) {
  const channels: string[] = []
  const tasks = new Map<string, { client: Backend; followUpRevision: number }>()
  const children = new Map<string, { client: Backend; childTaskId: string }>()
  const operations = new Map<string, Backend>()
  let busy = false
  let writingInterview = false
  let generation = 0
  let selecting = false
  let workspace: { client: Backend; id: string } | undefined
  let authorization: { client: Backend; target: InterviewRelease; imported: boolean; revision: number } | undefined

  function authorized(client: Backend, target: InterviewRelease, allowImport = false) {
    return authorization?.client === client && (allowImport || !authorization.imported) &&
      authorization.target.sessionId === target.sessionId && authorization.target.interviewId === target.interviewId &&
      authorization.target.grantId === target.grantId
  }

  function checkWorkspace(client: Backend, id: string | undefined) {
    const current = workspace?.client === client ? workspace.id : undefined
    if (id !== current) throw new TaskError(id ? '请重新选择项目文件夹' : '请先解除项目关联')
  }

  async function writeInterview<T>(operation: () => Promise<T>) {
    if (busy || selecting || writingInterview) throw new TaskError('请等待当前操作完成')
    writingInterview = true
    try { return await operation() } finally { writingInterview = false }
  }
  type Handler = (client: Backend, ...params: unknown[]) => Promise<unknown>
  function handle(channel: string, handler: Handler) {
    channels.push(channel)
    ipcMain.handle(channel, async (event, ...params: unknown[]) => {
      if (window.isDestroyed() || event.sender !== window.webContents ||
          !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) throw new Error('窗口已失效')
      try {
        return await handler(session.current(), ...params)
      } catch (error) {
        throw new Error(description(channel, error))
      }
    })
  }

  handle('library', (client, action) => libraryAction(session, client, action))
  handle('practiceQueue', practiceQueue)
  handle('preview', (client, card) => client.request('review.preview', reference.parse(card)))
  handle('answer', (client, card) => client.request('card.answer', reference.parse(card)))
  handle('settings', (client, service) => client.settings(kind.parse(service)))
  handle('configure', (client, service, value) => client.configure(kind.parse(service), update.parse(value)))
  handle('documents', documents)
  handle('document', document)
  handle('batch', batch)
  handle('citation', (client, id) => client.request('card.citation', { cardId: z.uuid().parse(id) }))
  handle('importDocument', async (client, title, bytes, type, expectedId) => {
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new TaskError(noText)
    return client.importDocument(z.string().max(512).parse(title), bytes, format.parse(type),
      documentId.optional().parse(expectedId))
  })

  handle('interview:projects', async client => z.array(interviewProject).parse(
    await client.request('interview.projects')))
  handle('interview:saveProject', (client, raw) => writeInterview(async () => {
    const params = saveInterviewProject.parse(raw)
    if (params.workspaceId) checkWorkspace(client, params.workspaceId)
    const result = interviewProject.parse(await client.request('interview.saveProject', params))
    if (params.id && params.id !== result.id) throw new TaskError('面试项目不匹配')
    return result
  }))
  handle('interview:deleteProject', (client, raw) => writeInterview(async () => {
    await client.request('interview.deleteProject', deleteInterviewProject.parse(raw))
  }))
  handle('interview:list', async (client, offset) => z.array(interviewSummary).parse(
    await client.request('interview.list', interviewList.parse({ offset, limit: 20 }))))
  handle('interview:get', async (client, raw) => {
    const query = interviewGet.parse(raw)
    const result = interviewSnapshot.parse(await client.request('interview.get', query))
    if (query.sessionId !== result.sessionId || query.interviewId !== result.interviewId ||
        (query.batchId && result.batch?.id !== query.batchId) ||
        (query.reportId && result.report?.reportId !== query.reportId)) throw new TaskError('面试记录不匹配')
    return result
  })
  handle('interview:command', (client, raw) => writeInterview(async () => {
    const command = interviewCommand.parse(raw)
    const source = generation
    const imported = command.action === 'import' || command.action === 'resumeImport'
    const live = command.action === 'create' || command.action === 'resume'
    if (live || imported) checkWorkspace(client, live ? command.workspaceId : undefined)
    if (command.action === 'again' && !authorized(client, command)) throw new TaskError('请重新授权本场面试')
    const receipt = interviewReceipt.parse(await client.request('interview.command', command, 15_000))
    if (receipt.grantId && (imported || live || command.action === 'again')) {
      const target = { sessionId: command.sessionId, grantId: receipt.grantId,
        interviewId: command.action === 'again' ? command.newInterviewId
          : 'interviewId' in command ? command.interviewId : command.sessionId }
      // The renderer may disappear while Python is resolving the text service.
      if (source !== generation || client.stopped) {
        if (!client.stopped) await client.request('interview.release', target)
        throw new TaskError('窗口已失效')
      }
      authorization = { client, target, imported, revision: receipt.revision }
    } else if (authorization?.client === client && authorization.target.sessionId === command.sessionId &&
        receipt.revision > authorization.revision && ['pause', 'delete', 'end'].includes(command.action)) {
      // A replayed pause receipt can predate the current grant.
      authorization = undefined
      workspace = undefined
    }
    return receipt
  }))
  handle('interview:release', async (client, raw) => {
    const target = interviewRelease.parse(raw)
    if (!authorized(client, target, true)) return
    await client.request('interview.release', target)
    if (authorized(client, target, true)) {
      authorization = undefined
      workspace = undefined
    }
  })
  handle('interview:evidence', async (client, raw) => interviewEvidence.parse(
    await client.request('interview.evidence', evidenceRequest.parse(raw))))
  handle('interview:citation', async (client, raw) => interviewCitation.parse(
    await client.request('interview.citation', reference.strict().parse(raw))))

  handle('workspace:select', async (client, ...args) => {
    if (args.length || selecting || busy || writingInterview) throw new TaskError('暂时无法选择目录')
    const source = generation
    selecting = true
    try {
      const result = await dialog.showOpenDialog(window, {
        title: '选择只读工作目录', properties: ['openDirectory', 'noResolveAliases']
      })
      if (result.canceled || result.filePaths.length !== 1 || generation !== source || client.stopped) return null
      const selected = z.strictObject({ id: z.uuid(), name: z.string().min(1) }).parse(
        await client.request('workspace.select', { directory: result.filePaths[0] }))
      if (generation !== source || client.stopped) {
        await client.request('workspace.release', { id: selected.id })
        return null
      }
      authorization = undefined
      workspace = { client, id: selected.id }
      return selected
    } finally { selecting = false }
  })
  handle('workspace:release', async (client, raw) => {
    const id = z.uuid().parse(raw)
    if (workspace?.client !== client || workspace.id !== id) return
    await client.request('workspace.release', { id })
    if (workspace?.client === client && workspace.id === id) {
      workspace = undefined
      authorization = undefined
    }
  })
  handle('backup', async (client, restore) => {
    for (const [id, child] of children) if (child.client !== client) children.delete(id)
    if (busy || selecting || writingInterview || tasks.size || children.size) throw new TaskError('请先结束当前任务', 'state')
    busy = true
    const source = generation
    try {
      return await backup(window, client, dataDir, z.boolean().parse(restore),
        () => source === generation && !client.stopped && !window.isDestroyed())
    } finally { busy = false }
  })
  handle('agent:run', async (client, raw) => {
    const task = taskSchema.parse(raw)
    const id = task.taskId
    if (task.method === 'interview' && (!client.methods.includes('interview.get') ||
        !authorized(client, task, task.action !== 'next'))) {
      throw new TaskError('请重新授权本场面试', 'state')
    }
    if (busy || tasks.has(id)) throw new TaskError('请先结束当前任务', 'state')
    const owner = { client, followUpRevision: 0 }
    tasks.set(id, owner)
    try {
      return await client.runTask(task, progress => {
        if (tasks.get(id) === owner && !window.webContents.isDestroyed()) {
          window.webContents.send('agent:update', progress)
        }
      })
    } finally {
      if (tasks.get(id) === owner) tasks.delete(id)
    }
  })
  for (const method of ['steering', 'steer'] as const) {
    handle('agent:' + method, async (client, raw) => {
      const params = (method === 'steer' ? steeringCommand : steeringTarget).parse(raw)
      if ('taskId' in params ? tasks.get(params.taskId)?.client !== client : !authorized(client, params)) {
        throw new TaskError('此次任务或授权已结束', 'state')
      }
      return steeringState.parse(await client.request('task.' + method, params))
    })
  }
  handle('agent:followUp', async (client, raw) => {
    const command = followUpCommand.parse(raw)
    const owner = tasks.get(command.taskId)
    if (owner?.client !== client) throw new TaskError('本次生成已结束')
    const source = generation
    const receipt = followUpReceipt.parse(await client.request('task.followUp', command))
    const { childTaskId } = receipt
    if (childTaskId === command.taskId || !!childTaskId !== !!command.action) throw new TaskError('查重预约回执无效')
    if (source !== generation || client.stopped) {
      if (childTaskId) await client.cancelTask(childTaskId).catch(() => {})
      throw new TaskError('窗口已失效')
    }
    // Replaying a prior receipt after withdrawal must never restore a child.
    if (receipt.revision > owner.followUpRevision) {
      owner.followUpRevision = receipt.revision
      if (childTaskId) children.set(command.taskId, { client, childTaskId })
      else children.delete(command.taskId)
    }
    return receipt
  })
  handle('agent:followUpStatus', async (client, raw) => {
    const query = followUpQuery.parse(raw)
    const child = children.get(query.taskId)
    if (child?.client !== client || child.childTaskId !== query.childTaskId) throw new TaskError('查重任务已结束')
    const result = duplicateResult.parse(await client.request('task.followUpStatus', query))
    if (children.get(query.taskId) !== child) throw new TaskError('查重任务已失效')
    if (result.status !== 'running' && result.status !== 'queued') children.delete(query.taskId)
    return result
  })
  handle('draft:check', async (client, raw) =>
    duplicateResult.parse(await client.checkDrafts(duplicateCheck.parse(raw))))
  handle('agent:cancel', async (client, raw) => {
    const id = z.uuid().parse(raw)
    if (tasks.get(id)?.client === client) await client.cancelTask(id)
    for (const [parent, child] of children) {
      if (child.client === client && child.childTaskId === id) {
        children.delete(parent)
        await client.cancelTask(id)
      }
    }
  })
  handle('probe', async (client, value) => {
    const id = randomUUID()
    operations.set(id, client)
    try { return await client.probe(update.parse(value), id) } finally { operations.delete(id) }
  })
  handle('transcribe', async (client, bytes, requestId) => {
    const id = z.uuid().parse(requestId)
    if (!(bytes instanceof Uint8Array) || operations.has(id)) throw new TaskError('录音无效')
    operations.set(id, client)
    try { return await client.transcribe(bytes, id) } finally { operations.delete(id) }
  })
  handle('cancelTranscription', async (client, raw) => {
    const id = z.uuid().parse(raw)
    if (operations.get(id) === client) await client.cancel(id)
  })

  function revoke() {
    generation++
    if (authorization) {
      void authorization.client.request('interview.release', authorization.target).catch(() => {})
      authorization = undefined
    }
    if (workspace) {
      void workspace.client.request('workspace.release', { id: workspace.id }).catch(() => {})
      workspace = undefined
    }
    for (const [id, { client }] of tasks) void client.cancelTask(id).catch(() => {})
    for (const { childTaskId, client } of children.values()) void client.cancelTask(childTaskId).catch(() => {})
    children.clear()
    for (const [id, client] of operations) void client.cancel(id).catch(() => {})
    tasks.clear()
    operations.clear()
  }
  window.webContents.on('render-process-gone', revoke)
  window.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) revoke()
  })
  window.once('closed', () => {
    revoke()
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
}
