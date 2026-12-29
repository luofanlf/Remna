import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, expect, _electron as electron } from '@playwright/test'
import { rehearsal } from './profile'

test('单实例后端崩溃只重启一次，输入保留，重启后旧预览失效', async () => {
  test.skip(!rehearsal, '仅验证新后端')
  const folder = await mkdtemp(join(tmpdir(), 'remna-restart-'))
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  const executablePath = binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  const args = [...(binary ? [] : [desktop]), '--user-data-dir=' + folder]
  const app = await electron.launch({ executablePath, args })
  const children = () => {
    const pids = spawnSync('/usr/bin/pgrep', ['-P', String(app.process().pid)], { encoding: 'utf8' })
    if (pids.status !== 0) return []
    return pids.stdout.trim().split(/\s+/).filter(pid => {
      const cmd = spawnSync('/bin/ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' })
      return cmd.stdout.includes('--data-dir ') && cmd.stdout.includes(folder.split('/').at(-1)!)
    }).map(Number)
  }
  try {
    const page = await app.firstWindow()
    await page.getByText('创建第一个分类').waitFor()
    expect(children()).toHaveLength(1)
    const first = children()[0]
    const other = spawn(executablePath, args, { stdio: 'ignore' })
    try {
      const exit = once(other, 'exit')
      await expect.poll(() => other.exitCode, { timeout: 8000 }).not.toBeNull()
      await exit
    } finally { if (other.exitCode === null) other.kill() }
    expect(children()).toEqual([first])
    await page.evaluate(async () => {
      const { decks } = await window.remna.library({ op: 'createDeck', name: '重启' })
      await window.remna.library({ op: 'addCard', deckId: decks[0].id, front: '重启问题', back: '重启答案' })
    })
    await page.reload()
    const input = page.getByLabel('你的回答')
    await input.fill('未保存回答')
    const attempt = await page.evaluate(async () => {
      const { cards } = await window.remna.library({ op: 'list' })
      return (await window.remna.preview(cards[0])).attempt
    })
    process.kill(first, 'SIGKILL')
    await expect.poll(children).toHaveLength(1)
    await expect.poll(() => children().some(pid => pid !== first)).toBe(true)
    await expect.poll(async () => page.evaluate(async () =>
      window.remna.library({ op: 'list' }).then(value => value.cards.length, () => 0))).toBe(1)
    await expect(input).toHaveValue('未保存回答')
    await expect(page.evaluate(token =>
      window.remna.library({ op: 'rate', grade: 3, attempt: token }), attempt)).rejects.toThrow()
    await page.getByRole('button', { name: '查看背面', exact: true }).click()
    await expect(page.getByText('重启答案', { exact: true })).toBeVisible()
    const [second] = children()
    expect(second).toBeTruthy()
    process.kill(second, 'SIGKILL')
    await expect.poll(children).toHaveLength(0)
    await expect(page.evaluate(() => window.remna.library({ op: 'list' }))).rejects.toThrow()
    expect(children()).toEqual([])
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})
