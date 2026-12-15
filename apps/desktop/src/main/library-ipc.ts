
import { transcribe } from './provider'
import { z } from 'zod'
import { grade } from './grading'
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
      const feedback = await grade(front, back, response, controller.signal)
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
    ipcMain.removeHandler('library')
    ipcMain.removeHandler('answer')
    ipcMain.removeHandler('preview')
  })
}
