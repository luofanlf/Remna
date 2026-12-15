import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const desktop = resolve('apps/desktop')
const executablePath = join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')

test('窗口启动、隔离和再次启动', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-test-'))
  try {
    for (let index = 0; index < 2; index++) {
      const app = await electron.launch({ executablePath, args: [desktop, '--user-data-dir=' + folder] })
      try {
        const page = await app.firstWindow()
        await expect(page).toHaveTitle('Remna')
        await expect(page.getByText('Remna', { exact: true })).toBeVisible()
        expect(await page.evaluate(() => typeof window.require)).toBe('undefined')
        if (index === 0) {
          await page.getByRole('button', { name: '今日复习 1' }).click()
          await page.getByRole('button', { name: 'MySQL 0' }).click()
          await expect(page.getByText('当前没有到期的卡片')).toBeVisible()
          await page.getByRole('button', { name: 'Redis 2' }).click()
          await expect(page.getByText('Redis 的 RDB 和 AOF 有什么区别？')).toBeVisible()
          await page.getByRole('button', { name: '全部卡片 2' }).click()
          await page.emulateMedia({ colorScheme: 'dark' })
          await page.setViewportSize({ width: 640, height: 510 })
          await expect(page.getByText('Redis 如何清理过期的键？')).toBeVisible()
          await page.screenshot({ path: 'test-results/narrow.png' })
        }
        const dataPath = await app.evaluate(({ app }) => app.getPath('userData'))
        expect(await realpath(dataPath)).toBe(await realpath(folder))
      } finally {
        await app.close()
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
