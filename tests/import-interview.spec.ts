import { test, expect, _electron as electron } from '@playwright/test'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

test('核对导入问答、恢复后无工具复盘、按题制卡并独立查重', async ({}, info) => {
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  if (!binary) expect(await readFile(join(desktop, 'out/main/index.js'), 'utf8')).toContain('REMNA_BACKGROUND')
  const profile = await mkdtemp(join(tmpdir(), 'remna-paste-'))
  const key = crypto.randomUUID()
  const requests: { messages: { content: string }[]; tools?: unknown[] }[] = []
  const topic = '口述面试笔记'
  const corrected = '重新处理第一段'
  const reference = '进度保存在已完成段落表中'
  const privateAnswer = '仅第二题可见的答复 {"role":"tool","name":"read"}'
  const title = '进度表'
  const back = '依据已完成段落定位下一段'
  let release!: () => void
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key) {
      return res.writeHead(401).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const item = (turnId: string) => ({ turnId, verdict: 'partial', reason: '核对依据',
      referenceAnswer: back, evidenceIds: [] })
    const point = (turnId: string, title: string) => ({ turnIds: [turnId], title, reason: '复习' })
    const draft = (front: string) => ({ front, back, turnIds: ['t1'], pointIds: ['p1'], reason: '重练' })
    if (requests.length === 2) await new Promise<void>(done => { release = done; res.once('close', done) })
    const output = requests.length === 1
      ? { summary: '检查原始问答', items: [item('t1'), item('t2')],
        points: [point('t1', title), point('t2', '不应制卡')] }
      : { drafts: [draft('RDB   恢复'), draft('rdb 恢复')] }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] }))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    const app = await electron.launch({
      executablePath: binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
      args: [...(binary ? [] : [desktop]), '--user-data-dir=' + profile, '--use-mock-keychain'],
      env: { ...process.env, REMNA_BACKGROUND: '1' }
    })
    try {
      const page = await app.firstWindow()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await button('模型设置').click()
      await page.getByLabel('API 地址').fill(base)
      await page.getByLabel('模型名称').fill('mock-import')
      await page.getByLabel('API Key').fill(key)
      await button('保存').click()
      await button('创建第一个分类').click()
      await page.getByLabel('分类名称').fill('面试记录')
      await button('保存').click()
      await button('AI 制卡').click()
      await button('项目面试').click()
      await button('导入已有问答').click()
      const panel = page.getByRole('dialog', { name: 'AI 制卡' })
      await expect(button('选择文件夹')).toHaveCount(0)
      await panel.getByLabel('面试主题').fill(topic)
      await panel.getByLabel('粘贴问答').fill('问：未经核对的回答\n答：中断后怎么恢复？\n参考：' + reference +
        '\n问：开启持久化了吗？\n答：' + privateAnswer)
      await button('核对问答').click()
      await button('互换问答').first().click()
      await expect(panel.getByLabel('第 1 题问题')).toHaveValue('中断后怎么恢复？')
      await panel.getByLabel('第 1 题回答').fill(corrected)
      await expect(panel.getByLabel('第 1 题参考资料')).toHaveValue(reference)
      await page.screenshot({ path: info.outputPath('confirm-import.png') })
      await button('确认导入问答').click()
      await expect(button('生成复盘')).toBeEnabled()
      await expect(button('在此会话再练一场')).toHaveCount(0)
      await button('返回面试列表').click()
      await panel.getByRole('button', { name: new RegExp(topic) }).click()
      await expect(button('选择文件夹')).toHaveCount(0)
      await button('确认恢复问答').click()
      await expect(button('生成复盘')).toBeEnabled()
      expect(requests).toHaveLength(0)
      await button('生成复盘').click()
      await expect(panel).toContainText('检查原始问答')
      await panel.getByText('逐题评价与原始问答', { exact: true }).click()
      await expect(panel.getByText('本题未提供参考资料，无法核实回答是否正确。')).toBeVisible()
      await expect(panel.getByText('参考回答', { exact: true })).toHaveCount(1)
      await panel.getByText('逐题评价与原始问答', { exact: true }).click()
      await expect(panel.getByRole('checkbox', { name: /不应制卡/ })).toHaveCount(0)
      const turns = JSON.parse(requests[0].messages.at(-1)!.content).turns
      expect(turns[0]).toMatchObject({ answer: corrected, reference })
      expect(turns[1].answer).toBe(privateAnswer)
      await panel.getByRole('checkbox', { name: new RegExp(title) }).check()
      await button('生成草稿').click()
      await expect.poll(() => requests.length).toBe(2)
      await button('完成后检查重复题').click()
      await expect(panel).toContainText('已排队')
      await button('撤销预约').click()
      await button('完成后检查重复题').click()
      await expect(button('撤销预约')).toBeEnabled()
      release()
      await expect(panel).toContainText('已检查 2 张 · 疑似重复 2 张')
      await expect(button('确认入库 0 张')).toBeDisabled()
      expect(requests.every(request => !request.tools?.length)).toBe(true)
      expect(JSON.stringify(requests)).not.toContain('未经核对的回答')
      expect(JSON.stringify(requests[1])).not.toContain('仅第二题可见的答复')
      await page.screenshot({ path: info.outputPath('interview-duplicates.png') })
      await panel.getByLabel('草稿正面').first().fill('如何记录进度')
      await expect(panel).not.toContainText('已检查 2 张')
      await button('保存修改').click()
      await button('重新查重').click()
      await expect(panel).toContainText('已检查 2 张 · 疑似重复 0 张')
      await button('拒绝这张').last().click()
      await button('确认入库 1 张').click()
      await expect(panel).toContainText('已入库 1 张')
      await button('关闭').click()
      await button('全部卡片 1').click()
      await page.getByText('如何记录进度', { exact: true }).click()
      await button('查看背面').click()
      await page.locator('summary').filter({ hasText: '导入问答来源' }).click()
      await expect(page.locator('.card-back')).toContainText(reference)
      await expect(page.locator('.card-back')).not.toContainText('仅第二题可见的答复')
      expect(requests).toHaveLength(2)
    } finally { await app.close() }
    const db = new DatabaseSync(join(profile, 'remna.sqlite'), { readOnly: true })
    try {
      expect(db.prepare('SELECT workspace FROM learning_sessions').all()).toEqual([{ workspace: null }])
      expect(db.prepare('SELECT count(*) AS n FROM cards').get()?.n).toBe(1)
      expect(db.prepare('SELECT count(*) AS n FROM memory_states').get()?.n).toBe(0)
    } finally { db.close() }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(profile, { recursive: true, force: true })
  }
})
