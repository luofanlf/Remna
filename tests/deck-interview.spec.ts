import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { configureText, launchInterview } from './interview-app'

const source = 'RDB 是某一时刻的数据快照。'
const privateNote = '仅存在于未授权分类的笔记'
const topic = '缓存持久化'
const point = '快照的时效性'
const front = '仅靠定时快照，断电会损失哪些写入？'
const back = '上次成功快照之后的写入可能丢失。'

test('仅关联分类的会话在最后一张卡删除后不再出题，补卡后可以恢复', async ({}, info) => {
  const profile = await mkdtemp(join(tmpdir(), 'remna-empty-source-'))
  let requests = 0
  const server = createServer((req, res) => {
    req.resume()
    requests++
    res.writeHead(503).end()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const app = await launchInterview(profile)
    try {
      const page = await app.firstWindow()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const main = page.getByRole('main', { name: 'AI 面试' })
      const addCard = async () => {
        await button('新建卡片').click()
        await page.getByLabel('正面').fill('RDB 是什么？')
        await page.getByLabel('背面').fill(source)
        await button('保存').click()
        await expect(button('数据库 1')).toBeVisible()
      }
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
      await configureText(page, base, 'mock-cards', crypto.randomUUID())
      await button('创建第一个分类').click()
      await page.getByLabel('分类名称').fill('数据库')
      await button('保存').click()
      await addCard()
      await button('AI 面试').click()
      await expect(main.getByRole('heading', { name: '新建面试项目' })).toBeVisible()
      await expect(main.getByLabel('项目名称')).toBeVisible()
      await expect(main.locator('.interview-sheet small')).toHaveCount(0)
      await expect(main).not.toContainText('尚未关联')
      await page.screenshot({ path: info.outputPath('project-new.png'), scale: 'css' })
      await main.getByLabel('项目名称').fill('后端专项')
      await main.getByLabel('关联卡片分类').selectOption({ label: '数据库' })
      await button('创建项目').click()
      await main.getByRole('button', { name: '新建会话', exact: true }).click()
      await main.getByLabel('面试主题').fill(topic)
      await button('确认开始面试').click()
      await expect(button('请求首题')).toBeEnabled()
      expect(requests).toBe(1)
      await button('闪卡').click()
      await button('数据库 1').click()
      await page.getByText('RDB 是什么？', { exact: true }).click()
      await button('更多操作').click()
      await button('编辑卡片').click()
      await button('删除卡片').click()
      await button('确认删除').click()
      await expect(button('数据库 0')).toBeVisible()
      await button('AI 面试').click()
      await button(topic).click()
      await expect(main).toContainText('关联分类已无卡片')
      await expect(button('确认恢复面试')).toBeDisabled()
      await button('闪卡').click()
      await addCard()
      await button('AI 面试').click()
      await button(topic).click()
      await button('确认恢复面试').click()
      await expect(button('请求首题')).toBeEnabled()
      expect(requests).toBe(1)
    } finally { await app.close() }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(profile, { recursive: true, force: true })
  }
})

test('只从关联分类取题，切换项目须重新授权，审核时另选目标分类', async ({}, info) => {
  const profile = await mkdtemp(join(tmpdir(), 'remna-deck-interview-'))
  const key = crypto.randomUUID()
  const requests: { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }[] = []
  let evidence: string
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key) {
      return res.writeHead(401).end()
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const request = JSON.parse(body)
    requests.push(request)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const respond = (value: object) => res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }]
    }))
    if (requests.length === 1) {
      // Empty keyword deliberately asks for all visible cards. The tool must still enforce the deck.
      const call = { id: 'lookup', type: 'function', function: { name: 'search_cards', arguments: '{"keyword":""}' } }
      return res.end(JSON.stringify({ choices: [{ message: { tool_calls: [call] }, finish_reason: 'tool_calls' }] }))
    }
    if (requests.length === 2) {
      const result = request.messages.at(-1)
      if (result.role !== 'tool') return res.end('{}')
      evidence = JSON.parse(result.content).evidenceId
      return respond({ action: 'ask', question: 'RDB 会保留断电前的所有修改吗？',
        focus: point, parentTurnId: null, evidenceIds: [evidence] })
    }
    if (requests.length === 3) return respond({
      summary: '需注意快照时点',
      items: [{ turnId: 't1', verdict: 'incorrect', reason: '混淆快照与实时记录', referenceAnswer: back, evidenceIds: [evidence] }],
      points: [{ title: point, turnIds: ['t1'], reason: '区分持久化策略' }]
    })
    return respond({ drafts: [{ front, back, reason: '复习', pointIds: ['p1'], turnIds: ['t1'] }] })
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    const app = await launchInterview(profile)
    try {
      const page = await app.firstWindow()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      const main = page.getByRole('main', { name: 'AI 面试' })
      const nav = page.getByRole('navigation', { name: '面试项目' })
      const stages = main.getByRole('group', { name: '会话流程' })
      await configureText(page, base, 'mock-cards', key)
      for (const [entry, name, question, answer] of [
        ['创建第一个分类', '数据库', 'RDB 是什么？', source],
        ['新建分类', '面试错题', '另一份 RDB 笔记', privateNote]
      ]) {
        await button(entry).click()
        await page.getByLabel('分类名称').fill(name)
        await button('保存').click()
        await button('新建卡片').click()
        await page.getByLabel('正面').fill(question)
        await page.getByLabel('背面').fill(answer)
        await button('保存').click()
        await expect(button(name + ' 1')).toBeVisible()
      }
      await button('AI 面试').click()
      await main.getByLabel('项目名称').fill('后端专项')
      await main.getByLabel('关联卡片分类').selectOption({ label: '数据库' })
      await button('创建项目').click()
      await main.getByRole('button', { name: '新建会话', exact: true }).click()
      await expect(button('选择文件夹')).toHaveCount(0)
      await main.getByLabel('面试主题').fill(topic)
      await expect(main.getByLabel('目标分类')).toHaveValue('')
      await expect(main).not.toContainText('首场主题将作为会话名称')
      await expect(main).toContainText('关联分类的卡片正背面')
      await main.locator('.interview-sheet').screenshot({ path: info.outputPath('session-new.png'), scale: 'css' })
      expect(requests).toHaveLength(0)
      await button('确认开始面试').click()
      const answer = main.getByLabel('面试回答')
      await answer.fill('能，所有修改都会被保留。')
      await expect(stages.getByRole('button', { name: '复盘' })).toBeDisabled()
      await expect(stages.getByRole('button', { name: '制卡' })).toBeDisabled()
      await button('闪卡').click()
      await button('继续编辑').click()
      await expect(answer).toHaveValue('能，所有修改都会被保留。')
      expect(JSON.stringify(requests[0])).not.toContain(source)
      expect(JSON.parse(requests[1].messages.at(-1)!.content).items).toEqual([
        expect.objectContaining({ front: 'RDB 是什么？', back: source })
      ])
      await button('提交并结束').click()
      await expect(button('生成复盘')).toBeEnabled()
      await nav.getByRole('button', { name: '新建面试项目' }).click()
      await main.getByLabel('项目名称').fill('第二个项目')
      await button('创建项目').click()
      await expect(main).toContainText('第二个项目')
      await expect(main).not.toContainText(topic)
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
      await page.setViewportSize({ width: 720, height: 520 })
      await page.emulateMedia({ colorScheme: 'dark' })
      const original = nav.getByRole('button', { name: topic, exact: true })
      await expect(original).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath('interview-projects.png') })
      await original.click()
      await expect(button('确认恢复面试')).toBeVisible()
      await expect(button('生成复盘')).toHaveCount(0)
      await page.setViewportSize(viewport)
      await page.emulateMedia({ colorScheme: null })
      await button('确认恢复面试').click()
      expect(requests).toHaveLength(2)
      await stages.getByRole('button', { name: '面试' }).click()
      await expect(main).toContainText('能，所有修改都会被保留。')
      await stages.getByRole('button', { name: '复盘' }).click()
      await button('生成复盘').click()
      await main.getByRole('checkbox', { name: new RegExp(point) }).check()
      await button('生成草稿').click()
      await expect(main.getByLabel('草稿正面')).toHaveValue(front)
      await expect(stages.getByRole('button', { name: /制卡/ })).toHaveAttribute('aria-pressed', 'true')
      await expect(button('确认入库 1 张')).toBeDisabled()
      await main.getByLabel('卡片分类').selectOption({ label: '面试错题' })
      await button('保存修改').click()
      await expect(button('确认入库 1 张')).toBeEnabled()
      expect(await page.evaluate(async () => (await window.remna.library({ op: 'list' })).total)).toBe(2)
      await button('确认入库 1 张').click()
      await expect(main).toContainText('已入库 1 张')
      await button('闪卡').click()
      await expect(button('数据库 1')).toBeVisible()
      await expect(button('面试错题 2')).toHaveAttribute('aria-pressed', 'true')
      await page.getByText(front, { exact: true }).click()
      await button('翻页').click()
      await page.locator('summary').filter({ hasText: '面试来源' }).click()
      await page.locator('summary').filter({ hasText: '查看依据' }).click()
      await expect(page.locator('.card-back')).toContainText(source)
      const db = new DatabaseSync(join(profile, 'remna.sqlite'), { readOnly: true })
      try {
        expect(db.prepare('SELECT workspace FROM learning_sessions').all()).toEqual([{ workspace: null }])
      } finally { db.close() }
      // Keep the back open across spaces. Only its provenance should disappear.
      await button('AI 面试').click()
      await expect(page.locator('.card-back .project')).toHaveCount(0)
      await button('后端专项').click()
      await original.click()
      await button('删除整个会话').click()
      await button('确认删除会话').click()
      await expect(main).toContainText('已删除整个会话')
      await expect(original).toHaveCount(0)
      await button('闪卡').click()
      await expect(page.locator('.card-back .reference-answer')).toHaveText(back)
      await expect(page.locator('.card-back')).not.toContainText(source)
      await expect(page.locator('.card-back')).not.toContainText('面试来源')
      expect(requests.map(r => r.tools?.map(t => t.function.name) ?? [])).toEqual([
        ['search_cards'], ['search_cards'], ['search_cards'], []
      ])
      expect(JSON.stringify(requests)).not.toContain(privateNote)
      expect(JSON.stringify(requests[3])).toContain(source)
    } finally { await app.close() }
    const db = new DatabaseSync(join(profile, 'remna.sqlite'), { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS n FROM learning_sessions').get()?.n).toBe(0)
      expect(db.prepare('SELECT count(*) AS n FROM memory_states').get()?.n).toBe(0)
    } finally { db.close() }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(profile, { recursive: true, force: true })
  }
})
