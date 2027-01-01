import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, sep } from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import { transferDirectory, type Backend } from './backend'
import { TaskError } from '../task-error'

const maxBytes = 257 * 1024 * 1024
const filters = [{ name: 'Remna 备份', extensions: ['remna'] }]

async function copyBackup(from: string, to: string, authorized: () => boolean) {
  const source = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const temp = join(dirname(to), randomUUID() + '.tmp')
  try {
    const stat = await source.stat()
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new TaskError('备份文件无效', 'state')
    const target = await open(temp, 'wx', 0o600)
    try {
      try {
        const chunk = Buffer.alloc(512 * 1024)
        let remaining = stat.size
        while (remaining > 0) {
          const { bytesRead } = await source.read(chunk, 0, Math.min(remaining, chunk.length))
          if (!bytesRead) throw new TaskError('备份文件不完整', 'state')
          await target.writeFile(chunk.subarray(0, bytesRead))
          remaining -= bytesRead
        }
        await target.sync()
      } finally { await target.close() }
      if (!authorized()) throw new TaskError('文件授权已失效', 'state')
      await rename(temp, to)
    } finally { await rm(temp, { force: true }) }
  } finally { await source.close() }
}

export async function backup(window: BrowserWindow, client: Backend, dataDir: string, restore: boolean,
  authorized: () => boolean) {
  async function selected(file: string) {
    const workspace = await transferDirectory(dataDir)
    const folder = await realpath(dirname(file))
    const name = basename(file)
    if (!isAbsolute(file) || !name.toLowerCase().endsWith('.remna') ||
        folder === workspace || folder.startsWith(workspace + sep) ||
        (!restore && folder === dirname(workspace) && /^before-restore-/i.test(name))) {
      throw new TaskError('请在中转目录外另选 .remna 文件', 'state')
    }
    const path = join(folder, name)
    const existing = await lstat(path).catch(error => {
      if (restore || error.code !== 'ENOENT') throw error
    })
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new TaskError('请选择普通备份文件', 'state')
    return { path, transfer: join(workspace, 'library.remna') }
  }
  if (!restore) {
    const result = await dialog.showSaveDialog(window, {
      title: '导出学习资料', defaultPath: 'Remna-' + Date.now() + '.remna', filters
    })
    if (result.canceled || !result.filePath || !authorized()) return ''
    const { path, transfer } = await selected(result.filePath)
    try {
      await client.request('backup.export', {}, 60_000)
      if (!authorized()) return ''
      await copyBackup(transfer, path, authorized)
      return '已导出备份'
    } finally { await rm(transfer, { force: true }) }
  }
  const files = await dialog.showOpenDialog(window, { title: '选择备份', filters, properties: ['openFile'] })
  if (files.canceled || files.filePaths.length !== 1 || !authorized()) return ''
  const { path, transfer } = await selected(files.filePaths[0])
  const confirm = await dialog.showMessageBox(window, {
    type: 'warning', title: '恢复备份', message: '替换当前资料、卡片和学习记录？',
    detail: '恢复会清除本机学习会话、面试项目及其关联、面试问答、工具记录、复盘报告、待审草稿及卡片的面试来源。恢复前自动保存的副本也不含这些记录。模型配置和密钥保留。',
    buttons: ['取消', '确认恢复'], defaultId: 0, cancelId: 0
  })
  if (confirm.response !== 1 || !authorized()) return ''
  try {
    await copyBackup(path, transfer, authorized)
    if (!authorized()) return ''
    const count = await client.request('backup.restore', { confirm: true }, 60_000)
    return '已恢复 ' + count + ' 张卡片。原资料已自动备份到本地。'
  } finally { await rm(transfer, { force: true }) }
}
