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
  ipcMain.handle('preview', (event, input: unknown) => {
    check(event)
    return library.preview(reference.parse(input))
  })
  ipcMain.handle('answer', (event, input: unknown) => {
    check(event)
    return library.answer(reference.parse(input))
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
    ipcMain.removeHandler('library')
    ipcMain.removeHandler('answer')
    ipcMain.removeHandler('preview')
  })
}
