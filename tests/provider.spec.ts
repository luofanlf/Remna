import { makeDue } from './profile'
import { execFileSync, spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'

test('模型重启、异常重试、笔记制卡、语音批改、评级覆盖、离线加练与到期', async () => {
  const realTime = process.env.REMNA_REAL_TIME === '1'
  if (realTime) test.setTimeout(120_000)
  const folder = await mkdtemp(join(tmpdir(), 'remna-model-'))
  const desktop = resolve('apps/desktop')
  const binary = process.env.REMNA_PACKAGED
  const executablePath = binary || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
  const key = crypto.randomUUID()
  const requests: { front: string; back: string; response: string }[] = []
  let uploads = 0
  let pendingReload = false
  let disconnected = false
  let firstSections = 0
  let resumeGrade: (() => void) | undefined
  let resumeCards: (() => void) | undefined
  let resumeProbe: (() => void) | undefined
  let toolProbes = 0
  const event = (delta: object, finish_reason: string | null = null) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
  const end = 'data: [DONE]\n\n'
  const directions: string[] = []
  let secondSections = 0
  let finishDocument!: () => void
  let releaseSection!: () => void
  const paused = new Promise<void>(resolve => { releaseSection = resolve })
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/v1/audio/transcriptions') {
      uploads++
      if (!body.includes('answer.webm') || !body.includes('mock-speech') || uploads === 1) {
        res.writeHead(400).end()
      } else res.end(JSON.stringify({ text: '转写示例' }))
      return
    }
    const payload = JSON.parse(body)
    if (payload.tools && payload.messages[0].role === 'system') {
      const section = JSON.parse(payload.messages[1].content).section
      if (section.text === '首次导入') {
        pendingReload = true
        res.once('close', () => { disconnected = true })
        return
      }
      if (payload.messages.length === 2) {
        const message = { role: 'assistant', tool_calls: [
          { id: '1', type: 'function', function: { name: 'search_cards', arguments: '{"keyword":"Redis"}' } },
          ...(section.partial ? [{ id: '2', type: 'function', function: { name: 'read_document', arguments: '{}' } }] : [])
        ] }
        res.end(JSON.stringify({ choices: [{ message }] }))
        return
      }
      const source = section.partial ? JSON.parse(payload.messages.at(-1).content) : section
      directions.push(JSON.parse(payload.messages[1].content).request)
      const second = source.text.includes('AOF')
      if (!second) firstSections++
      if (second && ++secondSections === 1) await paused
      else if (second && secondSections === 2) {
        res.writeHead(503).end()
        return
      }
      const cards = [{
        category: 'Redis', front: second ? 'AOF 记录什么' : '快照类型',
        quote: second ? '写命令' : '快照', back: second ? '写命令' : '快照📚示例'
      }]
      if (second) {
        if (secondSections === 3) await new Promise<void>(resolve => { finishDocument = resolve; res.once('close', resolve) })
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ cards }) } }] }))
        return
      }
      if (!payload.stream) return res.writeHead(400).end()
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const args = JSON.stringify({ cards })
      const split = args.indexOf('📚') + 1
      res.write(event({ tool_calls: [{ index: 0, id: '3', type: 'function',
        function: { name: 'save_drafts', arguments: args.slice(0, split) } }] }))
      res.write(event({ tool_calls: [{ index: 0, function: { arguments: args.slice(split, -1) } }] }))
      await new Promise<void>(resolve => { resumeCards = resolve; res.once('close', resolve) })
      res.end(event({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls') + end)
      return
    }
    if (payload.messages[0].role === 'system') {
      const input = JSON.parse(payload.messages[1].content)
      requests.push(input)
      if (['慢响应', '失败示例', '快照'].includes(input.response)) {
        if (!payload.stream) return res.writeHead(400).end()
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        const feedback = '{"verdict":"correct","feedback":"含义😀一致","suggestedRating":"good","covered":["快照"],"missing":['
        const split = feedback.indexOf('😀') + 1
        res.write(event({ reasoning_content: '不可见的推理', content: feedback.slice(0, split) }))
        await new Promise<void>(resolve => { resumeGrade = resolve; res.once('close', resolve) })
        if (res.destroyed) return
        res.write(event({ content: feedback.slice(split) }))
        await new Promise<void>(resolve => { resumeGrade = resolve; res.once('close', resolve) })
        res.end(event({ content: input.response === '失败示例' ? '}' : '],"errors":[]}' }, 'stop') + end)
        return
      }
      if (input.response === 'RDB 快照' && 'stream' in payload) return res.writeHead(400).end()
      const valid = JSON.stringify({
        verdict: 'correct', feedback: '含义一致', suggestedRating: 'good',
        covered: ['快照'], missing: [], errors: []
      })
      res.end(JSON.stringify({ choices: [{ message: { content: valid } }] }))
      return
    }
    // Hold the last check on retest, then let the model decline tool calls.
    if (payload.tools && ++toolProbes === 2) {
      await new Promise<void>(resolve => { resumeProbe = resolve; res.once('close', resolve) })
      res.writeHead(400).end()
      return
    }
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
      let agentPid: string | undefined
      try {
        const page = await app.firstWindow()
        if (realTime) await app.evaluate(({ BrowserWindow }) => {
          const window = BrowserWindow.getAllWindows()[0]
          window.webContents.setBackgroundThrottling(false)
          window.hide()
        })
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        const generator = page.getByRole('dialog', { name: 'AI 制卡' })
        const progress = generator.getByRole('progressbar', { name: '制卡进度' })
        if (fresh) {
          await button('AI 制卡').click()
          await page.getByLabel('粘贴文本').fill('首次导入')
          await button('保存并预览').click()
          await page.getByLabel('出题要求').fill('保留这条要求')
          await button('配置文本模型').click()
          await page.getByLabel('API 地址').fill(base)
          await page.getByLabel('模型名称').fill('mock-model')
          await expect(page.getByLabel(/流式输出/)).toBeChecked()
          await page.getByLabel('API Key').fill(key)
          await button('保存').click()
          await expect(button('生成卡片')).toBeEnabled()
          await expect(page.getByLabel('出题要求')).toHaveValue('保留这条要求')
          await expect(progress).toHaveCount(0)
          await expect(generator.getByText(/共\s*\d+\s*段|已完成\s*\d+\s*段|已保存到本机/)).toHaveCount(0)
          const preview = generator.getByText('原文预览', { exact: true })
          const scope = generator.getByText(/mock-model.*资料片段/)
          await expect(scope).toBeHidden()
          await generator.screenshot({ path: test.info().outputPath('generate.png'), scale: 'css' })
          await preview.click()
          await expect(scope).toBeVisible()
          await preview.click()
          await button('生成卡片').click()
          await expect.poll(() => pendingReload).toBe(true)
          await expect(progress).toBeVisible()
          await page.reload()
          await expect.poll(() => disconnected).toBe(true)
          await expect(page.getByRole('dialog')).toHaveCount(0)
          const interrupted = await page.evaluate(async () => {
            const [source] = await window.remna.documents()
            return window.remna.batch(source.id)
          })
          expect(interrupted).toEqual({ completed: 0, cards: [] })
          expect(await readFile(join(folder, 'text-model.json'), 'utf8')).not.toContain(key)
        } else {
          await button('模型设置').click()
          const settings = page.getByRole('dialog', { name: '模型设置' })
          const status = settings.getByRole('status')
          const icons = status.locator('svg')
          await expect(settings.getByRole('group', { name: '已保存的密钥' })).toContainText('已加密保存')
          await expect(settings.locator('input[type=password]')).toHaveCount(0)
          await expect(status).toHaveCount(0)
          await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
          await button('测试连接').click()
          await expect(status).toContainText(/对话可用.*JSON 可用.*工具可用/)
          await expect(icons).toHaveCount(3)
          await settings.screenshot({ path: test.info().outputPath('probe-success.png') })

          await button('测试连接').click()
          await expect.poll(() => !!resumeProbe).toBe(true)
          await expect(status).toHaveText('正在测试连接…')
          await expect(icons).toHaveCount(1)
          expect(await icons.evaluate(icon => getComputedStyle(icon).animationName)).not.toBe('none')
          await expect(settings.locator('button[value=test]')).toBeDisabled()
          await expect(button('保存')).toBeDisabled()
          await expect(page.getByLabel('模型名称')).toBeDisabled()
          await settings.screenshot({ path: test.info().outputPath('probe-loading.png') })
          resumeProbe!()
          await expect(status).toContainText(/对话可用.*JSON 可用.*工具未验证/)
          await expect(icons).toHaveCount(3)
          await page.emulateMedia({ colorScheme: 'dark' })
          await settings.screenshot({ path: test.info().outputPath('probe-partial.png') })
          await page.emulateMedia({ colorScheme: null, reducedMotion: null })
          const config = await page.evaluate(() => window.remna.settings('text'))
          expect(config).toEqual({ base, model: 'mock-model', hasKey: true })
          await page.getByLabel('API 地址').fill(base + '/changed')
          await expect(status).toHaveCount(0)
          await button('测试连接').click()
          await expect(status).toContainText('更换地址后，请更换或删除已保存的 API Key')
          await expect(icons).toHaveCount(1)
          await button('语音').click()
          await expect(status).toHaveCount(0)
          await button('取消').click()
          await button('创建第一个分类').click()
          await page.getByLabel('分类名称').fill('Redis')
          await button('保存').click()
          await button('新建卡片').click()
          await page.getByLabel('正面').fill('RDB')
          await page.getByLabel('背面').fill('原始答案')
          await button('保存').click()
          await page.getByText('RDB', { exact: true }).click()
          await button('更多操作').click()
          await button('编辑卡片').click()
          await page.getByLabel('背面').fill('数据快照')
          await button('保存').click()
          await button('今日复习 1').click()
          await button('语音输入').click()
          await button('配置语音服务').click()
          await expect(button('语音')).toHaveAttribute('aria-pressed', 'true')
          await page.getByLabel('API 地址').fill(base)
          await page.getByLabel('模型名称').fill('mock-speech')
          await page.getByLabel('API Key').fill(key)
          await button('保存').click()
          const input = page.getByLabel('你的回答')
          await page.evaluate(() => {
            let deny = true
            const context = new AudioContext()
            const oscillator = context.createOscillator()
            oscillator.start()
            navigator.mediaDevices.getUserMedia = async () => {
              if (deny) {
                deny = false
                throw new DOMException('denied', 'NotAllowedError')
              }
              const output = context.createMediaStreamDestination()
              oscillator.connect(output)
              document.body.dataset.track = 'live'
              const track = output.stream.getAudioTracks()[0]
              const stop = track.stop.bind(track)
              track.stop = () => {
                stop()
                document.body.dataset.track = track.readyState
              }
              return output.stream
            }
          })
          await input.fill('原有文字')
          await button('语音输入').click()
          await expect(page.getByRole('alert')).toContainText('无法使用麦克风')
          await button('语音输入').click()
          await button('取消录音').click()
          await expect(page.locator('body')).toHaveAttribute('data-track', 'ended')
          expect(uploads).toBe(0)
          await button('语音输入').click()
          await page.getByText('1 秒', { exact: true }).waitFor()
          await button('结束录音').click()
          await expect(page.getByRole('alert')).toContainText('转写失败')
          await expect(input).toHaveValue('原有文字')
          await button('语音输入').click()
          await page.getByText('1 秒', { exact: true }).waitFor()
          await button('结束录音').click()
          await expect(input).toHaveValue('原有文字 转写示例')
          const live = page.getByRole('region', { name: '批改预览' })
          const waitForPreview = async () => {
            await expect(live.getByText('含义', { exact: true })).toBeVisible()
            await expect(live).not.toContainText(/correct|不可见的推理|suggestedRating/)
            resumeGrade!()
            await expect(live).toContainText('含义😀一致')
            await expect(live).toContainText('已答对　快照')
            await expect(page.getByText(/AI 建议/)).toHaveCount(0)
            await expect(page.locator('.ratings')).toHaveCount(0)
            await expect(button('翻页')).toBeDisabled()
          }
          await input.fill('慢响应')
          await button('AI 批改').click()
          await waitForPreview()
          await button('取消批改').click()
          await expect(live).toHaveCount(0)
          await expect(input).toBeEnabled()
          await expect(input).toHaveValue('慢响应')
          await button('AI 批改').click()
          await button('今日清单').click()
          await button('开始复习').click()
          await expect(input).toHaveValue('')
          await input.fill('失败示例')
          await button('AI 批改').click()
          await waitForPreview()
          resumeGrade!()
          await expect(page.getByRole('alert')).toContainText('格式异常')
          await expect(live).toHaveCount(0)
          await expect(input).toHaveValue('失败示例')
          await input.fill('快照')
          await button('AI 批改').click()
          await waitForPreview()
          await page.screenshot({ path: test.info().outputPath('grade-preview.png') })
          const pending = new DatabaseSync(join(folder, 'remna.sqlite'), { readOnly: true })
          try {
            expect(pending.prepare('SELECT count(*) AS n FROM review_logs').get()?.n).toBe(0)
          } finally { pending.close() }
          resumeGrade!()
          await expect(live).toHaveCount(0)
          await expect(page.getByText('AI 建议 · 良好')).toBeVisible()
          await expect(page.getByText('含义😀一致', { exact: true })).toBeVisible()
          expect(requests.filter(item => item.response === '快照')).toHaveLength(1)
          if (binary && process.platform === 'darwin') {
            const child = spawnSync('/usr/bin/pgrep', ['-P', String(app.process().pid), '-x', 'remna-agent'],
              { encoding: 'utf8' })
            expect(child.status).toBe(0)
            agentPid = child.stdout.trim()
            expect(agentPid).toMatch(/^\d+$/)
            const path = execFileSync('/bin/ps', ['-p', agentPid, '-o', 'comm='], { encoding: 'utf8' }).trim()
            expect(realpathSync(path)).toBe(realpathSync(resolve(binary, '../../Resources/remna-agent/remna-agent')))
          }
          expect(requests.at(-1)).toEqual({ front: 'RDB', back: '数据快照', response: '快照' })
          await page.getByRole('button', { name: /^困难/ }).click()
          await expect(button('今日复习 0')).toBeVisible()
          const db = new DatabaseSync(join(folder, 'remna.sqlite'))
          try {
            const row = db.prepare('SELECT grade, grading FROM review_logs').get()
            expect(row?.grade).toBe(2)
            expect(JSON.parse(String(row?.grading)).feedback.suggestedRating).toBe('good')
          } finally {
            db.close()
          }
          await button('AI 制卡').click()
          const notes = 'RDB 保存快照。' + '示例'.repeat(1894) + '\n\nAOF 记录写命令。'
          await page.getByLabel('粘贴文本').fill(notes)
          await button('保存并预览').click()
          await button('生成卡片').click()
          await expect.poll(() => !!resumeCards).toBe(true)
          const beforeSave = await page.evaluate(async () => {
            const doc = (await window.remna.documents()).find(item => item.title.startsWith('RDB'))!
            return window.remna.batch(doc.id)
          })
          expect(beforeSave).toEqual({ completed: 0, cards: [] })
          await button('调整方向').click()
          await page.getByLabel('后续出题要求').fill('只考概念')
          await button('确认调整').click()
          await expect(page.getByText('从第 2 段起使用新要求 · 只考概念')).toBeVisible()
          await button('撤回调整').click()
          await expect(button('撤回调整')).toHaveCount(0)
          await button('调整方向').click()
          await page.getByLabel('后续出题要求').fill('重点考 AOF')
          await button('确认调整').click()
          await expect(page.getByText('从第 2 段起使用新要求 · 重点考 AOF')).toBeVisible()
          resumeCards!()
          await expect.poll(() => secondSections).toBe(1)
          await expect(progress).toHaveJSProperty('value', 1)
          await expect(progress).toHaveJSProperty('max', 2)
          await expect(page.getByText('当前要求 · 重点考 AOF')).toBeVisible()
          await expect(button('调整方向')).toHaveCount(0)
          expect(directions).toEqual(['', '重点考 AOF'])
          const firstBack = page.getByRole('textbox', { name: '背面' }).first()
          await expect(firstBack).toHaveValue('快照📚示例')
          await firstBack.fill('编辑后的答案')
          await button('完成后检查重复题').click()
          await expect(button('撤销预约')).toBeEnabled()
          await button('停止生成').click()
          await expect(button('继续生成')).toBeVisible()
          await expect(progress).toHaveJSProperty('value', 1)
          releaseSection()
          await button('继续生成').click()
          await expect(page.getByRole('alert')).toContainText('503')
          await expect(firstBack).toHaveValue('编辑后的答案')
          await button('继续生成').click()
          await expect.poll(() => !!finishDocument).toBe(true)
          await button('完成后检查重复题').click()
          await expect(button('撤销预约')).toBeEnabled()
          finishDocument()
          await expect(page.getByText('已检查 1 张 · 疑似重复 0 张')).toBeVisible()
          await button('重新查重').click()
          await expect(page.getByText('已检查 2 张 · 疑似重复 0 张')).toBeVisible()
          await expect(button('确认入库 2 张')).toBeEnabled()
          await page.getByRole('checkbox').last().uncheck()
          expect(firstSections).toBe(1)
          expect(secondSections).toBe(3)
          expect(directions).toEqual(['', '重点考 AOF', '', ''])
          await expect(firstBack).toHaveValue('编辑后的答案')
          const doc = await page.evaluate(async () => (await window.remna.documents()).find(item => item.title.startsWith('RDB'))!)
          const batch = await page.evaluate(id => window.remna.batch(id), doc.id)
          await button('确认入库 1 张').click()
          await expect(button('全部卡片 2')).toBeVisible()
          await page.evaluate(({ id, card }) => window.remna.library({
            op: 'accept', documentId: id, cards: [card]
          }), { id: doc.id, card: batch.cards[0] })
          expect(await page.evaluate(async () => (await window.remna.library({ op: 'list' })).cards.length)).toBe(2)
          await page.getByText('快照类型', { exact: true }).click()
          // Grading revealed the previous answer automatically without teaching the gesture.
          await expect(page.locator('.turn-hint')).toBeVisible()
          await button('翻页').click()
          await expect(page.getByText('编辑后的答案')).toBeVisible()
          await page.locator('summary').click()
          await expect(page.locator('.flash details p')).toHaveText('快照')
          await button('返回列表').click()
          await button('模型设置').click()
          await page.getByLabel(/流式输出/).uncheck()
          await button('保存').click()
          await button('模型设置').click()
          await expect(page.getByLabel(/流式输出/)).not.toBeChecked()
          await button('取消').click()
          await button('今日复习 1').click()
          await button('语音输入').click()
          await page.getByText('1 秒', { exact: true }).waitFor()
          await button('结束录音').click()
          await expect(input).toHaveValue('转写示例')
          await input.fill('RDB 快照')
          await button('AI 批改').click()
          await expect(page.getByText('AI 建议 · 良好')).toBeVisible()
          expect(requests.at(-1)).toEqual({
            front: '快照类型', back: '编辑后的答案', response: 'RDB 快照'
          })
          await page.getByRole('button', { name: /^重来/ }).click()
          await expect(button('今日复习 0')).toBeVisible()
          const imported = () => page.evaluate(async () =>
            (await window.remna.library({ op: 'list' })).cards.find(card => card.front === '快照类型')!)
          const planned = await imported()
          expect(planned.dueAt).toBeGreaterThan(Date.now())
          expect(planned.dueAt).toBeLessThanOrEqual(Date.now() + 60_000)

          // Take the provider offline and continue the same session via self-assessment.
          await new Promise<void>(resolve => server.close(() => resolve()))
          await button('继续加练').click()
          await input.fill('离线回答')
          await button('AI 批改').click()
          await expect(page.getByRole('alert')).toContainText('无法连接模型服务')
          await expect(input).toHaveValue('离线回答')
          await button('翻页').click()
          await button('良好').click()
          await button('翻页').click()
          await button('困难').click()
          await button('浏览卡片').click()
          await expect(button('今日复习 0')).toBeVisible()
          expect((await imported()).dueAt).toBe(planned.dueAt)
          if (!realTime) {
            makeDue(folder, 90_000)
            await page.clock.install()
            await page.clock.fastForward(90_000)
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
          }
          await button('今日复习 1').click({ timeout: realTime ? 80_000 : 5_000 })
          await expect(page.getByRole('heading', { name: '快照类型' })).toBeVisible()
          if (realTime) {
            await button('翻页').click()
            await expect(page.locator('.ratings button')).toHaveCount(4)
          }
        }
      } finally {
        await app.close()
        if (agentPid) {
          expect(spawnSync('/bin/ps', ['-p', agentPid, '-o', 'pid=']).status).toBe(1)
        }
      }
    }
  } finally {
    releaseSection()
    if (server.listening) server.close()
    await rm(folder, { recursive: true, force: true })
  }
})
