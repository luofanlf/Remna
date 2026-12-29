import { afterEach, expect, test, vi } from 'vitest'
import { change, navigate, refresh, startPractice, useView } from './store'
import type { Library } from '../shared/library'

const snapshot: Library = {
  at: 100, review: ['third', 'second'], total: 3, due: 2, nextRefreshAt: 500,
  decks: [{ id: 'a', name: '学习', total: 2, due: 1, nextRefreshAt: 500 },
    { id: 'b', name: '补充', total: 1, due: 1, nextRefreshAt: null }],
  cards: [
    { id: 'first', deckId: 'a', front: '未到期', revision: 1, dueAt: 500 },
    { id: 'second', deckId: 'a', front: '第二张', revision: 1, dueAt: null },
    { id: 'third', deckId: 'b', front: '第三张', revision: 1, dueAt: null }
  ]
}

afterEach(() => {
  useView.setState(useView.getInitialState(), true)
  vi.unstubAllGlobals()
})

test('按后端顺序打开复习和加练，不根据渲染层的时间重算', async () => {
  const practiceQueue = vi.fn().mockResolvedValue(['second', 'first'])
  vi.stubGlobal('window', { remna: { v2: true, library: async () => snapshot, practiceQueue } })
  await change({ op: 'list' })
  expect(useView.getState().selected).toBe('third')
  navigate({ deckId: 'a' })
  expect(useView.getState().selected).toBe('second')
  await startPractice(snapshot.cards)
  expect(practiceQueue).toHaveBeenCalledWith('a')
  expect(useView.getState().practice).toEqual(['second', 'first'])
})

test('延迟的刷新或加练结果不得覆盖新快照和用户导航', async () => {
  vi.stubGlobal('window', { remna: {
    v2: true, library: async () => snapshot, practiceQueue: async () => ['first']
  } })
  useView.setState({ library: snapshot })
  navigate({ deckId: 'a' })
  const pending = [refresh(), startPractice(snapshot.cards)]
  const updated = { ...snapshot, at: 600 }
  useView.setState({ library: updated })
  navigate({ deckId: 'b' })
  await Promise.all(pending)
  expect(useView.getState().library).toBe(updated)
  expect(useView.getState().practice).toBeNull()
  expect(useView.getState().selected).toBe('third')
})
