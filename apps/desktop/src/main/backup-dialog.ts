import { app, dialog, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { openLibrary } from './database'

export async function backupDialog(window: BrowserWindow, library: ReturnType<typeof openLibrary>, restore: boolean) {
  const filters = [{ name: 'Remna 备份', extensions: ['remna'] }]
  if (!restore) {
    const result = await dialog.showSaveDialog(window, {
      title: '导出学习资料', defaultPath: 'Remna-' + Date.now() + '.remna', filters
    })
    if (result.canceled || !result.filePath) return ''
    if (!result.filePath.endsWith('.remna')) throw new Error('请选择 .remna 文件名')
    library.exportTo(result.filePath)
    return '已导出备份'
  }
  const files = await dialog.showOpenDialog(window, { title: '选择备份', filters, properties: ['openFile'] })
  if (files.canceled || !files.filePaths.length) return ''
  const confirm = await dialog.showMessageBox(window, {
    type: 'warning', title: '恢复备份', message: '替换当前资料、卡片和学习记录？',
    detail: '恢复前会自动保存本地副本。模型配置和密钥继续沿用本机设置。',
    buttons: ['取消', '确认恢复'], defaultId: 0, cancelId: 0
  })
  if (confirm.response !== 1) return ''
  const recovery = join(app.getPath('userData'), 'before-restore-' + Date.now() + '.remna')
  try {
    const count = library.restoreFrom(files.filePaths[0], recovery)
    return '已恢复 ' + count + ' 张卡片。原资料备份在 ' + recovery
  } catch {
    throw new Error('无法恢复，请检查备份版本、完整性及磁盘空间。当前资料已保留。')
  }
}
