import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('后台窗口保持隐藏且无焦点，仍可点击、输入和截图', async ({}, info) => {
  test.skip(process.env.REMNA_BACKGROUND === '0', '仅检查后台模式')
  const folder = await mkdtemp(join(tmpdir(), 'remna-bg-probe-'))
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  const app = await electron.launch({
    executablePath: binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [...(binary ? [] : [desktop]), '--user-data-dir=' + folder, '--use-mock-keychain']
  })
  try {
    const page = await app.firstWindow()
    const events = await app.evaluateHandle(({ BrowserWindow }) => {
      const observed: string[] = []
      const [window] = BrowserWindow.getAllWindows()
      window.on('show', () => observed.push('show'))
      window.on('focus', () => observed.push('focus'))
      return observed
    })
    const checkHidden = async () => {
      const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(win => ({
        visible: win.isVisible(), focused: win.isFocused(), focusable: win.isFocusable()
      })))
      expect(windows).toEqual([{ visible: false, focused: false, focusable: false }])
      expect(await events.jsonValue()).toEqual([])
    }
    await expect(page.getByText('今日复习').first()).toBeVisible()
    await checkHidden()
    const before = await page.screenshot({ path: info.outputPath('library.png') })
    await page.getByRole('button', { name: '模型设置' }).click()
    const address = page.getByLabel('API 地址')
    await address.fill('http://127.0.0.1:1/v1')
    await expect(address).toHaveValue('http://127.0.0.1:1/v1')
    const after = await page.screenshot({ path: info.outputPath('settings.png') })
    expect(after.equals(before)).toBe(false)
    await checkHidden()
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})
