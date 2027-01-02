import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('预览与普通窗口并行，示例、翻页提示和模型设置独立，重启保留更改', async ({}, info) => {
  test.skip(!!process.env.REMNA_PACKAGED, 'Preview 仅在开发环境启动')
  const desktop = resolve('apps/desktop')
  expect(await readFile(join(desktop, 'out/main/index.js'), 'utf8')).toContain('REMNA_BACKGROUND')
  const root = await mkdtemp(join(tmpdir(), 'remna-preview-'))
  const profile = join(root, 'Remna Preview')
  const launch = (preview: boolean) => electron.launch({
    executablePath: join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [desktop, '--user-data-dir=' + (preview ? profile : join(root, 'Remna')), '--use-mock-keychain'],
    env: { ...process.env, REMNA_BACKGROUND: '1', REMNA_PREVIEW: preview ? '1' : '0' }
  })
  try {
    const normal = await launch(false)
    try {
      const ordinary = await normal.firstWindow()
      await expect(ordinary.getByText('创建第一个分类')).toBeVisible()
      await ordinary.evaluate(() => localStorage.setItem('remna.pageTurnLearned', '1'))
      const preview = await launch(true)
      try {
        const page = await preview.firstWindow()
        await expect(page).toHaveTitle('Remna Preview')
        await expect(page.getByText('预览', { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: '今日复习 6' })).toBeVisible()
        await expect(page.locator('.turn-hint')).toBeVisible()
        expect(await preview.evaluate(({ app, BrowserWindow }) => [
          app.getPath('userData'), app.getPath('sessionData'), BrowserWindow.getAllWindows()[0].isVisible()
        ])).toEqual([profile, profile, false])
        await page.screenshot({ path: info.outputPath('preview.png'), scale: 'css' })
        await page.getByRole('button', { name: '翻页', exact: true }).click()
        await page.getByRole('button', { name: /^良好/ }).click()
        await expect(page.getByRole('button', { name: '今日复习 5' })).toBeVisible()
        await expect(page.locator('.turn-hint')).toHaveCount(0)
        await page.evaluate(async () => {
          await window.remna.configure('text', { base: 'http://127.0.0.1:1/v1', model: 'sample' })
          await window.remna.library({ op: 'createDeck', name: '只在预览里' })
        })
        expect(await ordinary.evaluate(async () => [
          (await window.remna.library({ op: 'list' })).total, (await window.remna.settings('text')).model
        ])).toEqual([0, ''])
      } finally { await preview.close() }
      const reopened = await launch(true)
      try {
        const page = await reopened.firstWindow()
        await expect(page.getByText('只在预览里')).toBeVisible()
        await expect(page.getByRole('button', { name: '今日复习 5' })).toBeVisible()
        await expect(page.locator('.turn-hint')).toHaveCount(0)
        expect(await page.evaluate(async () => (await window.remna.settings('text')).model)).toBe('sample')
      } finally { await reopened.close() }
    } finally { await normal.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
