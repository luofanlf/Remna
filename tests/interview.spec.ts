import { test, expect } from '@playwright/test'
import { configureText, launchInterview } from './interview-app'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const topic = '导入进度练习'
const questions = ['中断后从哪继续？', '上一段没有生成草稿，重启后如何处理？', '重复确认如何避免重复入库？']
const answers = ['从第一个没有处理完的段落继续。', '没生成草稿就得重新处理。', '检查卡片关联标记再决定是否写入。']
const direction = '接下来请考察重复提交。'
const summary = '定位正确，需区分空段进度和重复确认。'
const correction = '按段记录完成状态，空段处理成功后也会跳过。'
const front = '为什么没有生成卡片也能跳过一段？'
const edited = '只要已有段落完成记录，重启就会跳过这一段。'

interface Request {
  messages: { role: string; content: string }[]
  tools?: { function: { name: string } }[]
  stream: boolean
}

// Use the actual IDs issued to read results, never a test-only route into the session.
function scriptedModel() {
  const requests: Request[] = []
  const evidence: string[] = []
  let release!: () => void
  const key = crypto.randomUUID()
  let uploads = 0
  let releaseSpeech!: () => void
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/audio/transcriptions' && req.headers.authorization === 'Bearer ' + key) {
      let audio = ''
      for await (const chunk of req) audio += chunk
      if (!audio.includes('answer.webm') || !audio.includes('mock-speech')) return res.writeHead(400).end()
      const n = ++uploads
      if (n === 3) await new Promise<void>(resolve => { releaseSpeech = resolve })
      return res.end(JSON.stringify({ text: n === 1 ? '口述草稿' : n === 2 ? '长'.repeat(4001) : '迟到的录音' }))
    }
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    const request: Request = JSON.parse(body)
    requests.push(request)
    const event = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    const done = 'data: [DONE]\n\n'
    const respond = (value: object) => {
      const json = JSON.stringify(value)
      res.write(event({ content: json.slice(0, -1) }, null))
      const finish = () => res.end(event({ content: '}' }, 'stop') + done)
      if (requests.length === 2) release = finish
      else finish()
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    switch (requests.length) {
      case 1:
      case 4:
      case 8: {
        const path = requests.length === 1 ? 'progress.py' : 'duplicate.py'
        const call = { index: 0, id: path, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path }) } }
        return res.end(event({ tool_calls: [call] }, 'tool_calls') + done)
      }
      case 2:
      case 5:
      case 9: {
        const tool = request.messages.at(-1)!
        if (tool.role !== 'tool') return res.end(done)
        const id = JSON.parse(tool.content).evidenceId
        evidence.push(id)
        if (requests.length === 9) return respond({ action: 'ask', question: '第二场如何测试事务回滚？',
          focus: '回滚', parentTurnId: null, evidenceIds: [id] })
        const first = requests.length === 2
        return respond({ action: 'ask', question: questions[first ? 0 : 2], focus: first ? '进度' : '防重',
          parentTurnId: null, evidenceIds: [id] })
      }
      case 3:
        return respond({ action: 'ask', question: questions[1], focus: '进度', parentTurnId: 't1', evidenceIds: [evidence[0]] })
      case 6:
        return respond({
          summary,
          items: [
            { turnId: 't1', verdict: 'partial', reason: '未说明如何记录进度。', referenceAnswer: correction, evidenceIds: [evidence[0]] },
            { turnId: 't2', verdict: 'incorrect', reason: '零张不代表失败。', referenceAnswer: correction, evidenceIds: [evidence[0]] },
            { turnId: 't3', verdict: 'correct', reason: '重复提交有保护。', referenceAnswer: '查询已关联卡片。', evidenceIds: [evidence[1]] }
          ],
          points: [
            { title: '恢复段落进度', turnIds: ['t1', 't2'], reason: '区分段数和卡片数。' },
            { title: '确认幂等性', turnIds: ['t3'], reason: '巩固防重机制。' }
          ]
        })
      case 7: {
        const point = JSON.parse(request.messages.at(-1)!.content).points?.[0]
        return respond({ drafts: [
          { front, back: correction, pointIds: [point?.pointId], turnIds: ['t1', 't2'], reason: '纠正空段误解。' }
        ] })
      }
      case 10:
        return respond({ action: 'finish', reason: '未找到更多依据' })
      default:
        return res.end(done)
    }
  })
  return { server, key, requests, uploads: () => uploads, finishSpeech: () => releaseSpeech(), releaseFirst: () => release() }
}

test('项目面试从追问中恢复，按方向换题，复盘后仅发送所选依据，审核入库并翻面回查', async ({}, info) => {
  const temp = await mkdtemp(join(tmpdir(), 'remna-interview-'))
  const profile = join(temp, 'profile')
  const project = join(temp, '示例项目')
  const { server, key, requests, uploads, finishSpeech, releaseFirst } = scriptedModel()
  const sent = (n: number) => JSON.stringify(requests[n - 1].messages)
  try {
    await mkdir(project)
    await writeFile(join(project, 'progress.py'), 'save_section_done(section)')
    await writeFile(join(project, 'duplicate.py'), 'find_accepted(card_id)')
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    for (const fresh of [true, false]) {
      const app = await launchInterview(profile)
      try {
        const page = await app.firstWindow()
        await app.evaluate(({ dialog }, directory) => {
          dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
        }, project)
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const interview = page.getByRole('main', { name: 'AI 面试' })
        const projects = page.getByRole('navigation', { name: '面试项目' })
        const newSession = interview.getByRole('button', { name: '新建会话', exact: true })
        const answer = interview.getByLabel('面试回答')
        if (fresh) {
          await configureText(page, base, 'mock-interview', key)
          await button('创建第一个分类').click()
          await page.getByLabel('分类名称').fill('项目经历')
          await button('保存').click()
        }
        await button('AI 面试').click()
        if (fresh) {
          await interview.getByLabel('项目名称').fill('工程实践')
          await button('选择文件夹').click()
          await expect(interview).toContainText('只读目录 · 示例项目')
          await button('创建项目').click()
          await newSession.click()
          await interview.getByLabel('面试主题').fill(topic)
          await interview.getByLabel('目标分类').selectOption({ label: '项目经历' })
          await expect(interview).toContainText('mock-interview')
          expect(requests).toHaveLength(0)
          await button('确认开始面试').click()
          // The SSE stream already contains the full question text, but no verified result yet.
          await expect.poll(() => requests.length).toBe(2)
          await expect(interview).not.toContainText(questions[0])
          await expect(answer).toHaveCount(0)
          releaseFirst()
          await expect(interview).toContainText(questions[0])
          await expect(interview).not.toContainText('mock-interview')
          await button('会话信息').click()
          await expect(interview).toContainText('示例项目')
          await expect(interview).toContainText('mock-interview')
          await button('会话信息').click()
          await expect(interview).not.toContainText('mock-interview')
          expect(requests[0].tools?.map(tool => tool.function.name).sort()).toEqual(['find', 'grep', 'ls', 'read'])
          expect(sent(1)).not.toContain('save_section_done')
          expect(sent(2)).toContain('save_section_done')
          await answer.fill('打字')
          await button('配置语音服务').click()
          const config = page.getByLabel('模型名称')
          await page.getByLabel('API 地址').fill(base)
          await config.fill('mock-speech')
          await page.getByLabel('API Key').fill(key)
          await button('保存').click()
          await page.evaluate(() => {
            const context = new AudioContext()
            const oscillator = context.createOscillator()
            oscillator.start()
            navigator.mediaDevices.getUserMedia = async () => {
              const output = context.createMediaStreamDestination()
              oscillator.connect(output)
              return output.stream
            }
          })
          await expect(button('语音输入')).toBeEnabled()
          await expect(interview).not.toContainText('转写时录音将发给')
          await button('语音输入').click()
          await expect(interview).toContainText('转写时录音将发给 mock-speech')
          await expect(button('提交并继续')).toBeDisabled()
          await expect(button('跳过这题')).toBeDisabled()
          await button('取消录音').click()
          await expect(interview).not.toContainText('转写时录音将发给')
          expect(uploads()).toBe(0)
          const dictate = async () => {
            await button('语音输入').click()
            await interview.getByText('1 秒', { exact: true }).waitFor()
            await button('结束录音并转写').click()
          }
          await dictate()
          await expect(answer).toHaveValue('打字 口述草稿')
          await dictate()
          await expect(answer).toHaveValue('打字 口述草稿 ' + '长'.repeat(4001))
          await expect(button('提交并继续')).toBeDisabled()
          await expect(interview).toContainText('请精简至 4000 字以内再提交')
          expect(requests).toHaveLength(2)
          await answer.fill(answers[0])
          await button('提交并继续').click()
          await expect(interview).toContainText(questions[1])
          await page.screenshot({ path: info.outputPath('interview-chat.png'), scale: 'css' })
          expect(sent(3)).toContain(answers[0])
          await dictate()
          await expect.poll(uploads).toBe(3)
          await button('暂停面试').click()
          finishSpeech()
          await expect(interview).toContainText('已暂停')
          expect(requests).toHaveLength(3)
          continue
        }
        await expect(projects).toContainText('工程实践')
        await projects.getByRole('button', { name: new RegExp(topic) }).click()
        await expect(interview).toContainText(questions[1])
        await expect(button('确认恢复面试')).toBeDisabled()
        await button('选择文件夹').click()
        await button('确认恢复面试').click()
        await expect(answer).toHaveValue('')
        await answer.fill(answers[1])
        await button('调整方向').click()
        await interview.getByLabel('后续出题要求').fill(direction)
        await button('确认调整').click()
        await expect(interview).toContainText('从第 3 题起使用新要求 · ' + direction)
        await expect(answer).toHaveValue(answers[1])
        expect(requests).toHaveLength(3)
        await button('提交并继续').click()
        await expect(interview).toContainText(questions[2])
        expect(sent(4)).toContain(direction)
        expect(sent(4)).toContain(answers[1])
        expect(sent(5)).toContain('find_accepted')
        await answer.fill(answers[2])
        await button('提交并结束').click()
        await expect(button('生成复盘')).toBeEnabled()
        expect(requests).toHaveLength(5)
        await button('生成复盘').click()
        await expect(interview).toContainText(summary)
        for (const text of answers) expect(sent(6)).toContain(text)
        await page.screenshot({ path: info.outputPath('interview-report.png'), scale: 'css' })
        const reason = interview.getByText(/区分段数和卡片数/)
        await expect(reason).toBeHidden()
        await interview.getByText('推荐理由', { exact: true }).click()
        await expect(reason).toBeVisible()
        await interview.getByText('推荐理由', { exact: true }).click()
        await interview.getByRole('checkbox', { name: /恢复段落进度/ }).check()
        await button('生成草稿').click()
        const back = interview.getByLabel('草稿背面')
        await expect(back).toHaveValue(correction)
        const evidence = interview.getByText('纠正空段误解。', { exact: true })
        await expect(evidence).toBeHidden()
        await interview.getByText('制卡依据', { exact: true }).click()
        await expect(evidence).toBeVisible()
        await interview.getByText('制卡依据', { exact: true }).click()
        for (const text of [answers[0], answers[1], correction, 'save_section_done', '恢复段落进度']) expect(sent(7)).toContain(text)
        for (const text of [summary, answers[2], '重复提交有保护', 'find_accepted', '确认幂等性', direction]) {
          expect(sent(7)).not.toContain(text)
        }
        await back.fill(edited)
        await button('保存修改').click()
        await expect(interview).toContainText('修改已保存')
        expect(await page.evaluate(async () => (await window.remna.library({ op: 'list' })).cards)).toEqual([])
        await interview.getByRole('button', { name: /^确认入库/ }).click()
        await expect(interview).toContainText('已入库 1 张')
        await button('在此会话再练一场').click()
        await interview.getByLabel('面试主题').fill('事务专项练习')
        await button('确认新场次').click()
        await expect(interview).toContainText('第 2 场 · 事务专项练习')
        await expect(interview.getByText('逐题评价与原始问答', { exact: true })).toHaveCount(0)
        await expect(interview).not.toContainText(answers[1])
        const history = interview.getByRole('checkbox', { name: /带入已复盘场次的考点/ })
        await expect(history).not.toBeChecked()
        await interview.locator('summary').filter({ hasText: '查看可参考' }).click()
        await expect(interview).toContainText('进度、防重')
        await history.check()
        await expect(interview.getByRole('checkbox', { name: /允许额外调用/ })).toHaveCount(0)
        expect(requests).toHaveLength(7)
        await page.screenshot({ path: info.outputPath('reviewed-topics.png') })
        await button('请求首题').click()
        await expect(interview).toContainText('第二场如何测试事务回滚？')
        for (const n of [8, 9]) {
          expect(sent(n)).toContain('previousTopics')
          for (const text of [...answers, summary, direction, correction, 'save_section_done']) {
            expect(sent(n)).not.toContain(text)
          }
        }
        await answer.fill('仅第二场可见的原答')
        await button('提交并结束').click()
        await button('清除摘要').click()
        await button('确认清除摘要').click()
        await expect(interview).toContainText('已清除本会话的摘要')
        await button('删除整个会话').click()
        await expect(interview).toContainText('本会话共 2 场面试')
        await interview.getByRole('alert').getByRole('button', { name: '取消' }).click()
        await button('返回面试列表').click()
        // A session appears once even after a second interview, and opens its latest round.
        await expect(projects.getByRole('button', { name: new RegExp(topic) })).toHaveCount(1)
        await expect(projects).not.toContainText('事务专项练习')
        await interview.getByRole('button', { name: new RegExp(topic) }).click()
        await expect(interview).toContainText('仅第二场可见的原答')
        await interview.getByLabel('切换场次').selectOption({ label: '第 1 场 · ' + topic })
        await expect(interview).toContainText(summary)
        await expect(interview).not.toContainText('仅第二场可见的原答')
        await button('返回面试列表').click()
        await button('项目设置').click()
        await expect(button('删除项目')).toHaveCount(0)
        await expect(interview).not.toContainText('关联变更仅用于新会话')
        await interview.getByLabel('关联卡片分类').selectOption({ label: '项目经历' })
        await expect(interview).toContainText('关联变更仅用于新会话')
        await button('保存关联').click()
        await expect(interview).toContainText('示例项目 · 只读')
        await expect(interview).toContainText('项目经历 · 1 张')
        await newSession.click()
        await button('选择文件夹').click()
        await interview.getByLabel('面试主题').fill('新会话')
        await button('确认开始面试').click()
        await expect(interview).toContainText('未找到更多依据')
        expect(requests[9].tools?.map(tool => tool.function.name).sort()).toEqual([
          'find', 'grep', 'ls', 'read', 'search_cards'
        ])
        expect(sent(10)).not.toContain('仅第二场可见的原答')
        expect(sent(10)).not.toContain(answers[1])
        expect(JSON.parse(requests[9].messages.at(-1)!.content)).not.toHaveProperty('previousTopics')
        await expect(projects).toContainText(topic)
        await expect(projects).toContainText('新会话')
        const sessions = await page.evaluate(() => window.remna.interviews(0))
        expect(new Set(sessions.map(row => row.projectId)).size).toBe(1)
        expect(sessions.filter(row => row.topic === '新会话')).toEqual([
          expect.objectContaining({ sourceDeckId: expect.any(String), workspaceName: '示例项目' })
        ])
        expect(sessions.filter(row => row.topic !== '新会话').map(row => row.sourceDeckId)).toEqual([null, null])
        await button('闪卡').click()
        await expect(projects).toHaveCount(0)
        // Source links must use the original, local evidence even if the project later changes.
        await writeFile(join(project, 'progress.py'), 'changed_after_review()')
        await button('全部卡片 1').click()
        await page.getByText(front, { exact: true }).click()
        await expect(page.getByText(answers[1], { exact: false })).toHaveCount(0)
        await button('翻页').click()
        await expect(page.getByText(edited, { exact: true })).toBeVisible()
        await page.locator('summary').filter({ hasText: '面试来源' }).click()
        const source = page.locator('.card-back')
        await expect(source).toContainText(answers[1])
        await expect(source).not.toContainText(answers[2])
        await source.locator('summary').filter({ hasText: '查看依据' }).first().click()
        await expect(source).toContainText('save_section_done')
        await expect(source).not.toContainText('changed_after_review')
        await page.screenshot({ path: info.outputPath('interview-card.png') })
      } finally { await app.close() }
    }
    expect(requests).toHaveLength(10)
    expect(requests.map(req => req.messages[0].content.match(/interview\.\w+/)?.[0])).toEqual([
      'interview.next', 'interview.next', 'interview.next', 'interview.next', 'interview.next',
      'interview.review', 'interview.cards', 'interview.next', 'interview.next', 'interview.next'
    ])
    expect(requests.every(request => request.stream)).toBe(true)
    expect(JSON.stringify(requests)).not.toContain(project)
    expect(JSON.stringify(requests)).not.toContain(key)
    const db = new DatabaseSync(join(profile, 'remna.sqlite'), { readOnly: true })
    try {
      const messages = JSON.stringify(db.prepare('SELECT payload FROM session_messages').all())
      for (const privateText of ['口述草稿', '迟到的录音', '长'.repeat(50)]) {
        expect(messages).not.toContain(privateText)
        expect(JSON.stringify(requests)).not.toContain(privateText)
      }
      expect(db.prepare('SELECT count(DISTINCT session_id) AS sessions, count(*) AS total FROM interviews').get())
        .toEqual({ sessions: 2, total: 3 })
      expect(db.prepare('SELECT count(*) AS n FROM interview_summaries').get()?.n).toBe(0)
      expect(db.prepare('SELECT front, back FROM cards').all()).toEqual([{ front, back: edited }])
      for (const table of ['memory_states', 'practice_logs', 'review_logs']) {
        expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0)
      }
    } finally { db.close() }
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(temp, { recursive: true, force: true })
  }
})
