import { expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchInterview as launchDesktop } from './interview-app'

test('文本模型设置损坏时仍可自评，修复配置后可原地重新读取', async ({}, info) => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-settings-'))
  const file = join(folder, 'text-model.json')
  const broken = '{"model":'
  try {
    const app = await launchDesktop(folder)
    try {
      const page = await app.firstWindow()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await expect(button('创建第一个分类')).toBeVisible()
      await page.evaluate(async () => {
        const { decks } = await window.remna.library({ op: 'createDeck', name: '测试分类' })
        await window.remna.library({ op: 'addCard', deckId: decks[0].id, front: '测试问题', back: '参考答案' })
      })
      await writeFile(file, broken, { flag: 'wx', mode: 0o600 })
      await page.reload()
      await expect(page.getByRole('status')).toContainText('批改设置读取失败')
      await page.getByLabel('你的回答').fill('我的答案')
      await expect(button('AI 批改')).toBeDisabled()
      await button('查看背面').click()
      await page.getByRole('button', { name: /^良好/ }).click()
      await expect(button('今日复习 0')).toBeVisible()

      await button('模型设置').click()
      const dialog = page.getByRole('dialog', { name: '模型设置' })
      await expect(dialog.getByRole('status')).toHaveText('模型设置读取失败，请检查配置文件格式和访问权限')
      await expect(button('保存')).toBeDisabled()
      await expect(button('测试连接')).toBeDisabled()
      await expect(button('重新读取')).toBeEnabled()
      await dialog.screenshot({ path: info.outputPath('settings-read-error.png') })
      expect(await readFile(file, 'utf8')).toBe(broken)

      const config = { base: 'http://127.0.0.1:1/v1', model: 'mock-local' }
      await writeFile(file, JSON.stringify(config))
      await button('重新读取').click()
      await expect(dialog.getByLabel('API 地址')).toHaveValue(config.base)
      await expect(dialog.getByLabel('模型名称')).toHaveValue(config.model)
      await expect(dialog.getByRole('status')).toHaveCount(0)
      await expect(button('重新读取')).toHaveCount(0)
      await expect(button('保存')).toBeEnabled()
    } finally { await app.close() }
  } finally { await rm(folder, { recursive: true, force: true }) }
})
