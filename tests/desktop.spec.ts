import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

const desktop = resolve('apps/desktop')
const packaged = process.env.REMNA_PACKAGED
const executablePath = packaged || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')

test('窗口隔离、分类管理、卡片编辑、重启和跨分类迁移', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-test-'))
  try {
    for (let index = 0; index < 2; index++) {
      const app = await electron.launch({ executablePath, args: [...(packaged ? [] : [desktop]), '--user-data-dir=' + folder] })
      try {
        const page = await app.firstWindow()
        await expect(page).toHaveTitle('Remna')
        await expect(page.getByText('Remna', { exact: true })).toBeVisible()
        expect(await page.evaluate(() => typeof window.require)).toBe('undefined')
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        if (index === 0) {
          await button('创建第一个分类').click()
          await page.getByLabel('分类名称').fill('Redis')
          await button('保存').click()
          await button('今日复习 0').click()
          await expect(page.getByText('当前没有到期的卡片')).toBeVisible()
          await button('新建分类').click()
          await page.getByLabel('分类名称').fill('redis')
          await button('保存').click()
          await expect(page.getByRole('alert')).toContainText('已存在')
          await page.getByLabel('分类名称').fill('MySQL')
          await button('保存').click()
          await button('Redis 0').click()
          await expect(button('今日复习 0')).toHaveAttribute('aria-pressed', 'true')
          await button('编辑分类').click()
          await page.getByLabel('分类名称').fill('Redis 面试')
          await button('保存').click()
          await page.emulateMedia({ colorScheme: 'dark' })
          await page.setViewportSize({ width: 640, height: 510 })
          await button('全部卡片 0').click()
          await button('新建卡片').click()
          await page.getByLabel('正面').fill('RDB 保存什么？')
          await page.getByLabel('背面').fill('快照')
          await button('保存').click()
          await page.getByText('RDB 保存什么？').click()
          await expect(page.getByText('快照')).toHaveCount(0)
          await button('查看背面').click()
          await expect(page.getByText('快照')).toBeVisible()
          await button('编辑卡片').click()
          await page.getByLabel('背面').fill('数据快照')
          await button('保存').click()
          await expect(button('Redis 面试 1')).toBeVisible()
        } else {
          await button('Redis 面试 1').click()
          await page.getByText('RDB 保存什么？').click()
          await button('查看背面').click()
          await expect(page.getByText('数据快照')).toBeVisible()
          await button('返回列表').click()
          await button('编辑分类').click()
          await button('删除分类').click()
          await button('取消').click()
          await expect(button('Redis 面试 1')).toBeVisible()
          await button('编辑分类').click()
          await button('删除分类').click()
          await page.getByRole('combobox').selectOption({ label: 'MySQL' })
          await button('确认删除').click()
          await expect(button('Redis 面试 1')).toHaveCount(0)
          await button('MySQL 1').click()
          await page.getByText('RDB 保存什么？').click()
          await button('编辑卡片').click()
          await button('删除卡片').click()
          await button('确认删除').click()
          await expect(button('MySQL 0')).toBeVisible()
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
