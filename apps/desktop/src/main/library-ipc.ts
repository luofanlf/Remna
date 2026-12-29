import { backupDialog } from './backup-dialog'
import { createRuntime } from './sidecar/runtime'
import { agentCommand } from './sidecar/transport'
import { createAgentTasks } from './agent-tasks'
import { chat, transcribe, probe, save, service, settings } from './provider'
import { z } from 'zod'
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { actionSchema, reference } from '../shared/library'
import type { openLibrary } from './database'

export function registerLibrary(window: BrowserWindow, library: ReturnType<typeof openLibrary>) {
  function check(event: IpcMainInvokeEvent) {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('窗口已失效')
    }
  }
  ipcMain.handle('settings', (event, kind) => {
    check(event)
    return settings(service.parse(kind))
  })
  ipcMain.handle('configure', (event, kind, update) => {
    check(event)
    return save(service.parse(kind), update)
  })
  ipcMain.handle('probe', (event, update) => {
    check(event)
    return probe(update)
  })
  const agent = createRuntime(process.env.REMNA_AGENT_RUNTIME,
    agentCommand(app.isPackaged, app.isPackaged ? process.resourcesPath : app.getAppPath()))
  const tasks = createAgentTasks(library, chat, update => {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('agent:update', update)
    }
  }, agent.runtime)
  app.once('will-quit', event => {
    event.preventDefault()
    tasks.cancelAll()
    void agent.close().finally(() => setImmediate(() => app.quit()))
  })
  window.once('closed', tasks.cancelAll)
  window.webContents.on('render-process-gone', tasks.cancelAll)
  window.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) tasks.cancelAll()
  })
  ipcMain.handle('agent:run', (event, raw) => {
    check(event)
    return tasks.run(raw)
  })
  ipcMain.handle('agent:cancel', (event, id) => {
    check(event)
    tasks.cancel(z.uuid().parse(id))
  })
  ipcMain.handle('transcribe', (event, audio) => {
    check(event)
    if (!(audio instanceof Uint8Array) || !audio.length || audio.byteLength > 20_000_000)
      throw new Error('录音为空或过长，请重新录制')
    return transcribe(audio)
  })
  ipcMain.handle('addDocument', (event, input) => {
    check(event)
    return library.documents.add(input)
  })
  ipcMain.handle('document', (event, id) => {
    check(event)
    return library.documents.get(z.string().length(64).parse(id))
  })
  ipcMain.handle('documents', event => {
    check(event)
    return library.documents.list()
  })
  ipcMain.handle('batch', (event, id) => {
    check(event)
    return library.drafts.batch(z.string().length(64).parse(id))
  })
  ipcMain.handle('citation', (event, id) => {
    check(event)
    return library.drafts.citation(z.uuid().parse(id))
  })
  ipcMain.handle('backup', (event, restore) => {
    check(event)
    if (tasks.busy()) throw new Error('请先结束当前模型任务')
    return backupDialog(window, library, z.boolean().parse(restore))
  })
  ipcMain.handle('preview', (event, input: unknown) => {
    check(event)
    return library.preview(reference.parse(input))
  })
  ipcMain.handle('answer', (event, input: unknown) => {
    check(event)
    return library.content(reference.parse(input)).back
  })
  ipcMain.handle('library', (event, input: unknown) => {
    check(event)
    const parsed = actionSchema.safeParse(input)
    if (!parsed.success) throw new Error('请检查输入内容和长度')
    try {
      return parsed.data.op === 'list' ? library.read() : library.write(parsed.data)
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        throw new Error('该分类名称已存在')
      }
      throw error
    }
  })
  window.once('closed', () => {
    ipcMain.removeHandler('settings')
    ipcMain.removeHandler('configure')
    ipcMain.removeHandler('probe')
    ipcMain.removeHandler('agent:run')
    ipcMain.removeHandler('agent:cancel')
    ipcMain.removeHandler('transcribe')
    ipcMain.removeHandler('addDocument')
    ipcMain.removeHandler('document')
    ipcMain.removeHandler('documents')
    ipcMain.removeHandler('citation')
    ipcMain.removeHandler('batch')
    ipcMain.removeHandler('backup')
    ipcMain.removeHandler('library')
    ipcMain.removeHandler('answer')
    ipcMain.removeHandler('preview')
  })
}
