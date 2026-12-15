import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

test('模型探测、密钥隔离、重启与服务地址绑定', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-model-'))
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  const executablePath = binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  const key = crypto.randomUUID()
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const payload = JSON.parse(body)
    const message = payload.tools ? {
      tool_calls: [{ id: '1', type: 'function', function: { name: 'ping', arguments: '{}' } }]
    } : { content: JSON.stringify({ ok: true }) }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  try {
    for (const fresh of [true, false]) {
      const args = [...(binary ? [] : [desktop]), '--user-data-dir=' + folder, '--use-mock-keychain']
      const app = await electron.launch({ executablePath, args })
      try {
        const page = await app.firstWindow()
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await button('模型设置').click()
        if (fresh) {
          await page.getByLabel('API 地址').fill(base)
          await page.getByLabel('模型名称').fill('mock-model')
          await page.getByLabel('API Key').fill(key)
          await button('保存').click()
          await expect(page.getByRole('dialog')).toHaveCount(0)
          expect(await readFile(join(folder, 'text-model.json'), 'utf8')).not.toContain(key)
        } else {
          await expect(page.getByLabel('API Key')).toHaveValue('')
          await button('测试连接').click()
          await expect(page.getByRole('status')).toContainText('工具可用')
          const config = await page.evaluate(() => window.remna.settings('text'))
          expect(config).toEqual({ base, model: 'mock-model', hasKey: true })
          await page.getByLabel('API 地址').fill(base + '/changed')
          await button('测试连接').click()
          await expect(page.getByRole('status')).toContainText('重新输入密钥')
          await button('取消').click()
        }
      } finally {
        await app.close()
      }
    }
  } finally {
    server.close()
    await rm(folder, { recursive: true, force: true })
  }
})
