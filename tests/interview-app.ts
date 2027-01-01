import { _electron as electron, expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export async function launchInterview(profile: string) {
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  // The Playwright config performs the equivalent preflight on packaged apps.
  if (!binary) expect(await readFile(join(desktop, 'out/main/index.js'), 'utf8')).toContain('REMNA_BACKGROUND')
  return electron.launch({
    executablePath: binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [...(binary ? [] : [desktop]), '--user-data-dir=' + profile, '--use-mock-keychain'],
    env: { ...process.env, REMNA_BACKGROUND: '1' }
  })
}

export async function configureText(page: Page, base: string, model: string, key: string) {
  await page.getByRole('button', { name: '模型设置', exact: true }).click()
  await page.getByLabel('API 地址').fill(base)
  await page.getByLabel('模型名称').fill(model)
  await page.getByLabel('API Key').fill(key)
  await page.getByRole('button', { name: '保存', exact: true }).click()
}
