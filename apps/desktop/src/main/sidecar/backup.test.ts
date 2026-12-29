import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { expect, test, vi } from 'vitest'
import { startBackend } from './backend'
import { backup } from './backup'
import { agentCommand } from './transport'

const dialog = vi.hoisted(() => ({ showSaveDialog: vi.fn(), showOpenDialog: vi.fn(), showMessageBox: vi.fn() }))
vi.mock('electron', () => ({ dialog }))

test('备份仅在授权后交接，拒绝链接及覆盖恢复副本，取消与失败清除中转', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'remna-transfer-'))
  const command = process.env.REMNA_TEST_BACKEND
    ? { file: process.env.REMNA_TEST_BACKEND, args: [] } : agentCommand(false, process.cwd())
  const backend = await startBackend(command, dir)
  const transfer = join(dir, '.remna-transfer')
  const archive = join(dir, 'export.remna')
  const link = join(dir, 'alias.remna')
  const run = (restore: boolean, authorized = () => true) =>
    backup({} as BrowserWindow, backend, dir, restore, authorized)
  try {
    dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: archive })
    dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [archive] })
    dialog.showMessageBox.mockResolvedValue({ response: 1 })
    await writeFile(archive, 'old')
    let checks = 0
    await expect(run(false, () => ++checks < 3)).rejects.toThrow('授权已失效')
    expect(await readFile(archive, 'utf8')).toBe('old')
    expect(await readdir(transfer)).toEqual([])
    await expect(run(true)).rejects.toThrow()
    expect(await readdir(transfer)).toEqual([])
    expect(await run(false)).toBe('已导出备份')
    const exported = await readFile(archive)
    expect(await run(true)).toContain('已恢复 0 张卡片')
    const recovery = (await readdir(dir)).find(name => name.startsWith('before-restore-'))
    expect(recovery).toBeDefined()
    await symlink(archive, link)
    for (const filePath of [join(transfer, 'library.remna'), join(dir, recovery!), link]) {
      dialog.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath })
      await expect(run(false)).rejects.toThrow()
    }
    dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [link] })
    await expect(run(true)).rejects.toThrow()
    expect(await readFile(archive)).toEqual(exported)
    expect(await readdir(transfer)).toEqual([])
  } finally {
    await backend.close()
    await rm(dir, { recursive: true, force: true })
  }
})
