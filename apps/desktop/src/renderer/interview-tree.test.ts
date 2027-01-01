import { expect, test, vi } from 'vitest'
import type { InterviewSummary } from '../shared/interview'
import { interviewTree } from './interview-tree'

function round(number: number, projectId = 'a', sessionId = 'one'): InterviewSummary {
  return { number, sessionId, interviewId: sessionId + number, projectId, project: '同名项目', createdAt: number,
    workspaceName: null, sourceDeckId: null, topic: '主题' + number, phase: 'review', paused: true, imported: false }
}

test('跨页场次归并到同一会话，按项目 ID 隔离，同名主题不混淆', async () => {
  const records = [round(1, 'a', 'two'), round(1, 'b', 'three'), ...Array.from({ length: 20 }, (_, i) => round(20 - i))]
  const list = vi.fn(async (offset: number) => records.slice(offset, offset + 20))
  const tree = await interviewTree(list, () => true)
  expect(list.mock.calls).toEqual([[0], [20]])
  expect([...tree!.get('a')!.keys()]).toEqual(['two', 'one'])
  expect([...tree!.get('b')!.keys()]).toEqual(['three'])
  expect(tree!.get('a')!.get('one')).toMatchObject({ title: '主题1', latest: { number: 20 } })
  expect(tree!.get('a')!.get('one')!.rounds).toHaveLength(20)
})

test('导航或断开后不继续请求下一页，也不发布旧树', async () => {
  let current = true
  const list = vi.fn(async () => {
    current = false
    return Array.from({ length: 20 }, (_, i) => round(i + 1))
  })
  expect(await interviewTree(list, () => current)).toBeUndefined()
  expect(list).toHaveBeenCalledOnce()
})
