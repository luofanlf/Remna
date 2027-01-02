import { DatabaseSync } from 'node:sqlite'
import { test, expect, _electron as electron } from '@playwright/test'
import { makeDue } from './profile'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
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
        const decks = page.getByRole('navigation', { name: '分类' })
        const heading = decks.getByRole('heading', { level: 2, name: /全部分类/ })
        if (index === 0) {
          await expect(heading).toHaveText(/全部分类\s*0$/)
          await expect(heading).toHaveJSProperty('tabIndex', -1)
          await expect(decks.getByRole('button', { name: /全部分类/ })).toHaveCount(0)
          await button('创建第一个分类').click()
          await page.getByLabel('分类名称').fill('Redis')
          await button('保存').click()
          await button('今日复习 0').click()
          await expect(button('新建卡片')).toBeVisible()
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
          await expect(button('Redis 面试 1')).toBeVisible()
          await expect(heading).toHaveText(/全部分类\s*2$/)
          await page.screenshot({ path: test.info().outputPath('catalogue.png'), scale: 'css' })
          await button('MySQL 0').click()
          await heading.click()
          await expect(button('全部卡片 0')).toHaveAttribute('aria-pressed', 'true')
          await button('MySQL 0').click()
          await expect(button('全部卡片 1')).toHaveAttribute('aria-pressed', 'true')
          await expect(button('MySQL 0')).toHaveAttribute('aria-pressed', 'false')
          await page.getByText('RDB 保存什么？').click()
          await expect(page.getByText('快照')).toHaveCount(0)
          await expect(page.locator('.turn-hint')).toBeVisible()
          await button('翻页').click()
          await expect(page.getByText('快照')).toBeVisible()
          await button('更多操作').click()
          await button('编辑卡片').click()
          await page.getByLabel('背面').fill('数据快照')
          await button('保存').click()
          await expect(button('Redis 面试 1')).toBeVisible()
        } else {
          await button('MySQL 0').click()
          await expect(button('今日复习 0')).toHaveAttribute('aria-pressed', 'true')
          await button('MySQL 0').click()
          await expect(button('今日复习 1')).toHaveAttribute('aria-pressed', 'true')
          await expect(page.locator('.flash h1')).toHaveText('RDB 保存什么？')
          await expect(button('语音输入')).toBeEnabled()
          await expect(button('AI 批改')).toBeEnabled()
          await expect(page.getByText(/尚未配置/)).toHaveCount(0)
          await expect(button('去设置')).toHaveCount(0)
          // A successful turn in browse persists across a full restart and applies in review.
          await expect(button('翻页')).toBeVisible()
          await expect(page.locator('.turn-hint')).toHaveCount(0)
          await page.screenshot({ path: 'test-results/home.png', scale: 'css' })
          const answer = page.getByLabel('你的回答')
          await answer.fill('自己的回答')
          await button('AI 批改').click()
          await expect(button('文本')).toHaveAttribute('aria-pressed', 'true')
          await button('取消').click()
          await expect(answer).toHaveValue('自己的回答')
          await button('语音输入').click()
          await expect(button('语音')).toHaveAttribute('aria-pressed', 'true')
          await button('取消').click()
          await expect(answer).toHaveValue('自己的回答')
          await button('翻页').click()
          await expect(page.getByText('自己的回答')).toBeVisible()
          await button('今日清单').click()
          await expect(button('今日复习 1')).toHaveAttribute('aria-pressed', 'true')
          await button('开始复习').click()
          await answer.fill('暂未提交的闪卡回答')
          await button('AI 面试').click()
          await expect(button('AI 制卡')).toHaveCount(0)
          await expect(button('Redis 面试 1')).toHaveCount(0)
          const workspace = await mkdtemp(join(tmpdir(), 'remna-project-'))
          try {
            const project = join(workspace, '示例项目')
            await mkdir(project)
            await app.evaluate(({ dialog }, path) => {
              dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
            }, project)
            await button('选择文件夹').click()
            await expect(page.getByText('只读目录 · 示例项目')).toBeVisible()
            await expect(page.getByText(workspace, { exact: false })).toHaveCount(0)
            await button('解除关联').click()
            await expect(button('选择文件夹')).toBeEnabled()
            await button('选择文件夹').click()
            await expect(button('解除关联')).toBeEnabled()
            await button('闪卡').click()
            await button('继续编辑').click()
            await expect(button('解除关联')).toBeEnabled()
            await button('闪卡').click()
            await button('放弃并离开').click()
            await expect(button('Redis 面试 1')).toBeVisible()
            await expect(page.locator('.flash h1')).toHaveText('RDB 保存什么？')
            await expect(answer).toHaveValue('暂未提交的闪卡回答')
            await button('AI 面试').click()
            await expect(button('选择文件夹')).toBeEnabled()
            await app.evaluate(({ dialog }) => {
              dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
            })
            await button('选择文件夹').click()
            await expect(button('选择文件夹')).toBeEnabled()
          } finally { await rm(workspace, { recursive: true, force: true }) }
          await button('闪卡').click()
          await button('AI 制卡').click()
          await expect(page.getByRole('dialog', { name: 'AI 制卡' })).toBeVisible()
          await page.screenshot({ path: test.info().outputPath('import-notes.png'), scale: 'css' })
          await expect(button('选择文件夹')).toHaveCount(0)
          await expect(button('项目面试')).toHaveCount(0)
          await button('配置文本模型').click()
          await expect(button('文本')).toHaveAttribute('aria-pressed', 'true')
          await button('取消').click()
          const file = page.getByLabel('选择资料文件')
          await file.setInputFiles({ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.from('   ') })
          await expect(page.getByRole('status')).toContainText('未提取到文字')
          await file.setInputFiles({ name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('Redis notes') })
          await page.locator('summary').click()
          await expect(page.getByText('Redis notes')).toBeVisible()
          const pdf = await app.evaluate(async ({ BrowserWindow }) =>
            (await BrowserWindow.getAllWindows()[0].webContents.printToPDF({})).toString('base64'))
          await button('返回资料列表').click()
          await page.getByLabel('粘贴文本').fill('Redis notes')
          await button('保存并预览').click()
          await expect(page.getByRole('status')).toContainText('相同内容')
          await button('返回资料列表').click()
          await file.setInputFiles({ name: 'lecture.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf, 'base64') })
          await button('确认导入 PDF').click()
          await page.locator('summary').click()
          await expect(page.getByText('第 1 页')).toBeVisible()
          await expect(page.locator('.source')).toContainText('Redis')
          await button('关闭').click()
          await button('全部卡片 1').click()
          await button('Redis 面试 1').click()
          await page.getByText('RDB 保存什么？').click()
          await button('翻页').click()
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
          await expect(heading).toHaveText(/全部分类\s*1$/)
          await button('MySQL 1').click()
          await page.getByText('RDB 保存什么？').click()
          await button('更多操作').click()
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

test('窄窗口加练新卡，长答案在卡内滚动，评级后仍是新卡', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-practice-'))
  const app = await electron.launch({ executablePath, args: [...(packaged ? [] : [desktop]), '--user-data-dir=' + folder] })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('创建第一个分类').click()
    await page.getByLabel('分类名称').fill('Redis')
    await button('保存').click()
    await button('新建卡片').click()
    await page.getByLabel('正面').fill('RDB 与 AOF 有什么区别？')
    await page.getByLabel('背面').fill('RDB 保存快照，AOF 记录写命令。\n'.repeat(30))
    await button('保存').click()
    await page.setViewportSize({ width: 640, height: 510 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await button('自由加练').click()
    await expect(page.locator('.turn-hint')).toBeVisible()
    await expect(button('语音输入')).toBeInViewport({ ratio: 1 })
    await expect(button('AI 批改')).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: 'test-results/compact.png', scale: 'css' })
    await button('语音输入').click()
    await expect(button('语音')).toHaveAttribute('aria-pressed', 'true')
    await page.getByLabel('API 地址').fill('http://127.0.0.1:65530/v1')
    await page.getByLabel('模型名称').fill('speech-only')
    await button('保存').click()
    await expect(button('AI 批改')).toBeEnabled()
    await expect(page.getByText(/尚未配置/)).toHaveCount(0)
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError') }
    })
    await button('语音输入').click()
    await expect(page.getByRole('alert')).toContainText('无法使用麦克风')
    await page.getByLabel('你的回答').fill('口述失败后改用文字')
    await button('翻页').click()
    await expect(page.getByText('口述失败后改用文字')).toBeVisible()
    await expect(page.locator('.ratings')).toBeInViewport({ ratio: 1 })
    const flash = page.locator('.card-back')
    expect(await flash.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
    await page.screenshot({ path: 'test-results/practice.png', scale: 'css' })
    await flash.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(page.locator('.ratings')).toBeInViewport({ ratio: 1 })
    await button('简单').click()
    await expect(page.getByText('本轮加练完成')).toBeVisible()
    await button('浏览卡片').click()
    await expect(page.getByText('新卡', { exact: true })).toBeVisible()
    await expect(button('今日复习 1')).toBeVisible()
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})

test('正式复习按预览写入一次，冲突、写入失败与跨日到期', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-review-'))
  const app = await electron.launch({ executablePath, args: [...(packaged ? [] : [desktop]), '--user-data-dir=' + folder] })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await button('创建第一个分类').click()
    await page.getByLabel('分类名称').fill('Redis')
    await button('保存').click()
    for (const front of ['快照', '日志']) {
      await button('新建卡片').click()
      await page.getByLabel('正面').fill(front)
      await page.getByLabel('背面').fill('参考内容')
      await button('保存').click()
    }
    await button('今日复习 2').click()
    const first = await page.locator('.flash h1').innerText()
    await button('翻页').click()
    await expect(page.locator('.ratings button small')).toHaveCount(4)
    await expect(button('回到正面')).toHaveCount(0)
    await expect(button('上一张')).toHaveCount(0)
    await expect(button('下一张')).toHaveCount(0)
    await expect(page.locator('.ratings')).toBeVisible()
    await page.screenshot({ path: 'test-results/review.png' })
    await page.getByRole('button', { name: /^良好/ }).click()
    await expect(button('今日复习 1')).toBeVisible()
    await expect(page.locator('.flash h1')).toHaveText(first === '日志' ? '快照' : '日志')
    const db = new DatabaseSync(join(folder, 'remna.sqlite'))
    try {
      const count = () => db.prepare('SELECT COUNT(*) AS n FROM review_logs').get()?.n
      expect(count()).toBe(1)
      const [a,b] = await page.evaluate(async () => {
        const { cards } = await window.remna.library({ op: 'list' })
        const card = cards.find(item => !item.dueAt)!
        return Promise.all([window.remna.preview(card), window.remna.preview(card)])
      })
      const commit = (attempt: string) => page.evaluate(
        token => window.remna.library({ op: 'rate', attempt: token, grade: 3 }), attempt
      )
      db.exec("CREATE TRIGGER fail_write BEFORE INSERT ON review_logs BEGIN SELECT RAISE(ABORT,'rollback'); END")
      await expect(commit(a.attempt)).rejects.toThrow()
      expect(db.prepare('SELECT COUNT(*) AS n FROM memory_states').get()?.n).toBe(1)
      db.exec('DROP TRIGGER fail_write')
      await Promise.all([commit(a.attempt), commit(a.attempt)])
      await expect(commit(b.attempt)).rejects.toThrow()
      expect(count()).toBe(2)
      const after = db.prepare('SELECT after_state FROM review_logs WHERE attempt_id=?').get(a.attempt)
      expect(Date.parse(JSON.parse(String(after?.after_state)).due)).toBe(a.choices[2].dueAt)
      await page.reload()
      await button('今日复习 0').click()
      await expect(page.getByText('当前没有到期的卡片')).toBeVisible()
      const snapshot = () => db.prepare('SELECT * FROM memory_states ORDER BY card_id').all()
      const before = snapshot()
      const archive = join(folder, 'export.remna')
      await app.evaluate(({ dialog }, path) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
      }, archive)
      await button('备份与恢复').click()
      await button('导出备份').click()
      await expect(page.getByRole('status')).toContainText('已导出')
      await button('关闭').click()
      await button('继续加练').click()
      const labels = ['重来', '困难', '良好', '简单']
      for (let round = 0; round < 2; round++) {
        if (round) await button('再练一轮').click()
        const question = await page.locator('.flash h1').innerText()
        await button('翻页').click()
        await expect(page.locator('.ratings button')).toHaveText(labels)
        await expect(button('回到正面')).toHaveCount(0)
        await expect(button('下一张')).toHaveCount(0)
        await button(labels[round * 2]).click()
        await expect(page.locator('.flash h1')).toHaveText(question === '日志' ? '快照' : '日志')
        await button('翻页').click()
        await button(labels[round * 2 + 1]).click()
        await expect(page.getByText('本轮加练完成')).toBeVisible()
      }
      await button('浏览卡片').click()
      await page.getByText('快照', { exact: true }).click()
      await button('翻页').click()
      await expect(page.locator('.ratings')).toHaveCount(0)
      await expect(button('回到正面')).toHaveCount(0)
      await expect(page.locator('.card-back')).toBeVisible()
      await expect(button('下一张')).toHaveCount(1)
      await button('下一张').click()
      await expect(page.locator('.flash h1')).toHaveText('日志')
      await button('上一张').click()
      await expect(page.locator('.flash h1')).toHaveText('快照')
      await button('返回列表').click()
      await button('自由加练').click()
      await button('翻页').click()
      await button('结束加练').click()
      const logs = db.prepare('SELECT grading FROM practice_logs ORDER BY rowid').all()
      expect(logs.map(row => JSON.parse(String(row.grading)).grade)).toEqual([1, 2, 3, 4])
      expect(count()).toBe(2)
      expect(snapshot()).toEqual(before)
      await button('备份与恢复').click()
      const scope = page.getByText(/备份范围 · 2 张卡片 · 未加密/)
      await expect(scope).toBeVisible()
      await scope.click()
      await expect(page.getByText(/学习会话、工具记录、密钥和录音不会导出/)).toContainText('面试项目及其关联')
      await expect(page.getByText(/恢复会覆盖当前卡库/)).toContainText('清除本机的面试项目和学习会话')
      await button('恢复备份').click()
      await expect(page.getByRole('status')).toContainText('已恢复 2 张卡片')
      await button('关闭').click()
      expect(db.prepare('SELECT count(*) AS n FROM practice_logs').get()?.n).toBe(0)
      expect(snapshot()).toEqual(before)
      await button('今日复习 0').click()
      makeDue(folder, 86400000)
      await page.clock.install()
      await page.clock.fastForward(86400000)
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(button('今日复习 2')).toBeVisible()
    } finally {
      db.close()
    }
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})

test('从 v1 卡库升级，离线自评后重启保留下一次到期时间', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-upgrade-'))
  const file = join(folder, 'remna.sqlite')
  try {
    // Freeze the original on-disk shape independently of the running app's migrations.
    const old = new DatabaseSync(file)
    try {
      old.exec(`
        CREATE TABLE decks (
          id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL
        );
        CREATE TABLE cards (
          id TEXT PRIMARY KEY, deck_id TEXT NOT NULL REFERENCES decks(id), front TEXT NOT NULL,
          back TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
        );
        CREATE INDEX cards_by_deck ON cards(deck_id);
        INSERT INTO decks VALUES ('00000000-0000-4000-8000-000000000001','旧分类',1);
        INSERT INTO cards VALUES ('00000000-0000-4000-8000-000000000002',
          '00000000-0000-4000-8000-000000000001','迁移前问题','迁移前答案',2,1);
        PRAGMA user_version=1;
      `)
    } finally {
      old.close()
    }
    let due: number | null = null
    for (const first of [true, false]) {
      const args = [...(packaged ? [] : [desktop]), '--user-data-dir=' + folder]
      const app = await electron.launch({ executablePath, args })
      try {
        const page = await app.firstWindow()
        const button = (name: string) => page.getByRole('button', { name, exact: true })
        await button('旧分类 1').click()
        if (first) {
          await button('今日复习 1').click()
          await expect(page.getByText('迁移前问题')).toBeVisible()
          await button('翻页').click()
          await expect(page.getByText('迁移前答案')).toBeVisible()
          await page.getByRole('button', { name: /^简单/ }).click()
        }
        await expect(button('今日复习 0')).toBeVisible()
        const card = await page.evaluate(async () => (await window.remna.library({ op: 'list' })).cards[0])
        expect(card.revision).toBe(2)
        if (first) {
          expect(card.dueAt).toBeGreaterThan(Date.now())
          due = card.dueAt
        } else expect(card.dueAt).toBe(due)
      } finally {
        await app.close()
      }
    }
    expect((await readdir(folder)).filter(name => name.startsWith('before-v'))).toEqual(['before-v1.sqlite'])
    const snapshot = new DatabaseSync(join(folder, 'before-v1.sqlite'), { readOnly: true })
    try {
      expect(snapshot.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
      expect(snapshot.prepare('SELECT revision, back FROM cards').get()).toEqual({ revision: 2, back: '迁移前答案' })
    } finally { snapshot.close() }
    const upgraded = new DatabaseSync(file, { readOnly: true })
    try {
      expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBeGreaterThanOrEqual(7)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT grade, card_revision FROM review_logs').all())
        .toEqual([{ grade: 4, card_revision: 2 }])
    } finally {
      upgraded.close()
    }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
