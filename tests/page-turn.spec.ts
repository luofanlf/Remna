import { launchInterview as launchDesktop } from './interview-app'
import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'

test('书角轻拖回弹，拖动翻面后手动评级，减少动态效果时直接翻面', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-turn-'))
  const desktop = resolve('apps/desktop')
  const packaged = process.env.REMNA_PACKAGED
  const app = await electron.launch({
    executablePath: packaged || join(desktop, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [...(packaged ? [] : [desktop]), '--user-data-dir=' + folder]
  })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const shot = (name: string) => page.screenshot({ path: 'test-results/' + name + '.png', scale: 'css' })
    await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'light' })
    await button('创建第一个分类').click()
    await page.getByLabel('分类名称').fill('Redis')
    await button('保存').click()
    for (const front of ['RDB 和 AOF 有什么区别？', 'Redis 如何实现持久化？']) {
      await button('新建卡片').click()
      await page.getByLabel('正面').fill(front)
      await page.getByLabel('背面').fill('RDB 定期保存数据快照。AOF 记录写入命令，重启时可以重放这些命令来恢复数据。')
      await button('保存').click()
    }
    await button('今日复习 2').click()
    const corner = button('翻页')
    const hand = corner.locator('.turn-hint')
    await expect(hand).toBeVisible()
    await expect(button('查看背面')).toHaveCount(0)
    await expect(page.locator('.physical-paper')).toBeVisible()
    await expect(corner).toBeEnabled()
    // Wait for service status to finish laying out the card before taking pointer coordinates.
    await expect(page.getByText('语音与批改尚未配置', { exact: false })).toBeVisible()
    await shot('first-turn')
    await corner.hover()
    await shot('rest')
    const box = (await corner.boundingBox())!
    const x = box.x + box.width - 18, y = box.y + box.height - 18
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 24, y - 16)
    await page.mouse.up()
    await expect(page.locator('.card-back')).toHaveCount(0)
    await expect(hand).toBeVisible()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 100, y - 65, { steps: 6 })
    await page.mouse.move(x - 310, y - 144, { steps: 8 })
    await page.mouse.up()
    await expect(page.locator('.turning')).toHaveCount(1)
    await expect(corner).toHaveCount(0)
    await shot('unfold')
    await expect(page.locator('.ratings')).toBeVisible()
    await expect(page.locator('.page-turn')).toHaveCount(0)
    await shot('back')
    await expect(button('今日复习 2')).toBeVisible()
    const arrived = page.evaluate(() => new Promise<void>(resolve => {
      function onEnd(event: AnimationEvent) {
        if (event.animationName !== 'card-in') return
        document.removeEventListener('animationend', onEnd)
        resolve()
      }
      document.addEventListener('animationend', onEnd)
    }))
    await page.getByRole('button', { name: /^良好/ }).click()
    await arrived
    await expect(button('今日复习 1')).toBeVisible()
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
    await expect(corner).toBeVisible()
    await expect(hand).toHaveCount(0)
    await shot('learned')
    await corner.press('Enter')
    await expect(page.locator('.ratings')).toBeVisible()
    expect(await page.locator('.flash').evaluate(el => el.getAnimations({ subtree: true }).length)).toBe(0)
    await button('今日清单').click()
    await expect(button('今日复习 1')).toBeVisible()
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true })
  }
})

test('长题在卡内滚动，读取失败保留手势，成功后切换分类也不再提示', async ({}, info) => {
  const folder = await mkdtemp(join(tmpdir(), 'remna-turn-retry-'))
  try {
    const app = await launchDesktop(folder)
    try {
      const page = await app.firstWindow()
      const button = (name: string) => page.getByRole('button', { name, exact: true })
      await expect(button('创建第一个分类')).toBeVisible()
      await page.evaluate(async () => {
        const { decks } = await window.remna.library({ op: 'createDeck', name: 'Redis' })
        const front = '高并发时客户端发现缓存过期，如何避免多个请求同时回源，重建同一份数据？\n'.repeat(24)
        await window.remna.library({ op: 'addCard', deckId: decks[0].id, front, back: '使用互斥锁。' })
      })
      await page.setViewportSize({ width: 640, height: 510 })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.reload()
      const hand = page.locator('.turn-hint')
      await expect(hand).toBeVisible()
      await page.getByLabel('你的回答').fill('我的回答\n'.repeat(12))
      const question = page.locator('.question')
      expect(await question.evaluate(el => {
        el.scrollTop = el.scrollHeight
        return el.scrollTop > 0 && el.scrollWidth === el.clientWidth
      })).toBe(true)
      await expect(hand).toBeInViewport({ ratio: 1 })
      await expect(button('AI 批改')).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath('long-front.png'), scale: 'css' })
      await page.evaluate(async () => {
        const { cards: [{ id, revision, deckId }] } = await window.remna.library({ op: 'list' })
        await window.remna.library({ op: 'editCard', id, revision, deckId, front: '如何避免并发重建？', back: '使用互斥锁。' })
      })
      await button('翻页').click()
      await expect(page.getByRole('alert')).toContainText('卡片已变更')
      await expect(hand).toBeVisible()
      await page.reload()
      await expect(hand).toBeVisible()
      await button('翻页').press('Space')
      await expect(page.locator('.ratings')).toBeVisible()
      // Re-enter from the list. Changing scope alone may retain the same card's open back.
      await button('今日清单').click()
      await button('Redis 1').click()
      await expect(button('翻页')).toBeEnabled()
      await expect(hand).toHaveCount(0)
    } finally { await app.close() }
  } finally { await rm(folder, { recursive: true, force: true }) }
})
