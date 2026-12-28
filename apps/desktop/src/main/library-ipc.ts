import { backupDialog } from './backup-dialog'
import { generate, grade } from '../agent/runtime'
import { sectionTools } from './agent-tools'

import { chat, transcribe } from './provider'
import { z } from 'zod'
import { probe, save, service, settings } from './provider'
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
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
  let grading: AbortController | undefined
  window.once('closed', () => grading?.abort())
  ipcMain.handle('cancelGrade', event => {
    check(event)
    grading?.abort()
  })
  ipcMain.handle('grade', async (event, raw, text) => {
    check(event)
    const card = reference.parse(raw)
    const response = z.string().trim().min(1).max(20000).parse(text)
    const { front, back } = library.content(card)
    grading?.abort()
    const controller = new AbortController()
    grading = controller
    try {
      const feedback = await grade({ version: 1, front, back, response }, chat, controller.signal)
      controller.signal.throwIfAborted()
      library.content(card)
      return feedback
    } finally {
      if (grading === controller) grading = undefined
    }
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
  let job: { token: string; controller: AbortController } | undefined
  window.once('closed', () => job?.controller.abort())
  ipcMain.handle('batch', (event, id) => {
    check(event)
    return library.drafts.batch(z.string().length(64).parse(id))
  })
  ipcMain.handle('citation', (event, id) => {
    check(event)
    return library.drafts.citation(z.uuid().parse(id))
  })
  ipcMain.handle('stopGeneration', (event, token) => {
    check(event)
    if (job && token === job.token) job.controller.abort()
  })
  ipcMain.handle('generate', async (event, raw) => {
    check(event)
    const { token, documentId, section, preferred, instruction } = z.object({
      token: z.uuid(), documentId: z.string().length(64), section: z.int().nonnegative(),
      preferred: z.string().max(36), instruction: z.string().max(500)
    }).parse(raw)
    const batch = library.drafts.batch(documentId)
    if (section !== batch.completed) return batch
    const part = library.documents.get(documentId).sections[section]
    if (!part) throw new Error('找不到这一段资料')
    const snapshot = library.read()
    const deck = snapshot.decks.find(item => item.id === preferred)
    if (preferred && !deck) throw new Error('目标分类不存在')
    const controller = new AbortController()
    job?.controller.abort()
    job = { token, controller }
    try {
      const cards = await generate({
        version: 1, section: part, preferred: deck?.name ?? '', instruction
      }, chat, sectionTools(part, snapshot), controller.signal)
      controller.signal.throwIfAborted()
      library.drafts.save(documentId, section, cards.map(card => ({
        ...card, category: deck?.name ?? card.category
      })))
      return library.drafts.batch(documentId)
    } finally {
      if (job?.controller === controller) job = undefined
    }
  })
  ipcMain.handle('backup', (event, restore) => {
    check(event)
    if (job || grading) throw new Error('请先结束当前模型任务')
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
    ipcMain.removeHandler('grade')
    ipcMain.removeHandler('cancelGrade')
    ipcMain.removeHandler('transcribe')
    ipcMain.removeHandler('addDocument')
    ipcMain.removeHandler('document')
    ipcMain.removeHandler('documents')
    ipcMain.removeHandler('citation')
    ipcMain.removeHandler('batch')
    ipcMain.removeHandler('generate')
    ipcMain.removeHandler('stopGeneration')
    ipcMain.removeHandler('backup')
    ipcMain.removeHandler('library')
    ipcMain.removeHandler('answer')
    ipcMain.removeHandler('preview')
  })
}
