import { BrowserWindow, ipcMain } from 'electron'
import { actionSchema } from '../shared/library'
import type { openLibrary } from './database'

export function registerLibrary(window: BrowserWindow, library: ReturnType<typeof openLibrary>) {
  ipcMain.handle('library', (event, input: unknown) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('窗口已失效')
    }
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
  window.once('closed', () => ipcMain.removeHandler('library'))
}
