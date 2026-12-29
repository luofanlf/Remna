import { afterAll, expect, test, vi } from 'vitest'
import { createAgentTasks } from './agent-tasks'
import type { Complete, Generated } from './sidecar/contract'
import { createPythonAgent } from './sidecar/client'
import { agentCommand } from './sidecar/transport'
import type { Task, TaskUpdate } from '../shared/tasks'

const agent = createPythonAgent(agentCommand(false, process.cwd()))
afterAll(() => agent.close())

const documentId = 'a'.repeat(64)
const job = (): Task => ({
  version: 1, taskId: crypto.randomUUID(), method: 'cards.generate', documentId, preferred: '', instruction: ''
})
const answer = (): Task => ({
  version: 1, taskId: crypto.randomUUID(), method: 'answer.grade',
  card: { id: crypto.randomUUID(), revision: 1 }, response: '我的回答'
})
const cards = { content: '{"cards":[{"front":"问题","back":"答案","category":"分类","quote":"原文"}]}' }
const feedback = { content: JSON.stringify({
  verdict: 'uncertain', suggestedRating: null, covered: [], missing: [], errors: [], feedback: '请自评'
}) }

function fixture(complete: Complete) {
  const saved: Generated[][] = []
  const updates: TaskUpdate[] = []
  const content = vi.fn(() => ({ front: '题目', back: '参考答案' }))
  const tasks = createAgentTasks({
    content, read: () => ({ cards: [], decks: [] }),
    documents: { get: () => ({
      id: documentId, title: '材料', sections: ['一', '二'].map(location => ({ text: '原文', location }))
    }) },
    drafts: {
      batch: () => ({ completed: saved.length }),
      save: (_id, index, batch) => {
        expect(index).toBe(saved.length)
        saved.push(batch)
      }
    }
  }, complete, event => updates.push(event), agent)
  return { tasks, content, saved, updates }
}

test('失败保留已保存分段，恢复从未完成段开始，事件不含原文或底层错误', async () => {
  const complete = vi.fn().mockResolvedValueOnce(cards)
    .mockRejectedValueOnce(new Error('secret')).mockResolvedValue(cards)
  const { tasks, saved, updates } = fixture(complete)
  const first = job()
  const result = await tasks.run(first)
  expect(result).toMatchObject({ taskId: first.taskId, type: 'failed', code: 'internal' })
  expect(saved).toHaveLength(1)
  expect(updates.map(event => event.type)).toEqual(['started', 'progress'])
  expect(JSON.stringify([result, updates])).not.toMatch(/secret|原文/)
  expect(await tasks.run(job())).toMatchObject({ type: 'completed' })
  expect(saved).toHaveLength(2)
  expect(complete).toHaveBeenCalledTimes(3)
  expect(updates.at(-1)).toMatchObject({ completed: 2, total: 2 })
  expect(tasks.busy()).toBe(false)
})

test('旧响应即使忽略取消也不能落库，旧任务清理不会影响新任务', async () => {
  const { tasks, saved } = fixture(async () => cards)
  const old = job()
  const next = job()
  const first = tasks.run(old)
  const second = tasks.run(next)
  tasks.cancel(old.taskId)
  expect(await first).toMatchObject({ type: 'cancelled' })
  expect(await second).toMatchObject({ type: 'completed' })
  expect(saved).toHaveLength(2)
})

test('独立取消、关闭窗口与重复 ID，非法请求不打断正在执行的任务', async () => {
  const { tasks, saved } = fixture(async () => cards)
  const task = job()
  const first = tasks.run(task)
  const other = tasks.run(answer())
  const duplicate = tasks.run(task)
  const invalid = tasks.run({ ...task, tools: ['delete_card'] })
  tasks.cancel(task.taskId)
  tasks.cancelAll()
  await expect(duplicate).rejects.toThrow('编号')
  await expect(invalid).rejects.toThrow('参数')
  expect(await first).toMatchObject({ type: 'cancelled' })
  expect(await other).toMatchObject({ type: 'cancelled' })
  expect(saved).toHaveLength(0)
  expect(tasks.busy()).toBe(false)
})

test('批改后再次校验卡片版本，拒绝过期反馈', async () => {
  const { tasks, content } = fixture(async () => feedback)
  const pending = tasks.run(answer())
  content.mockImplementation(() => { throw new Error('changed') })
  expect(await pending).toMatchObject({ type: 'failed', code: 'state' })
  expect(content).toHaveBeenCalledTimes(2)
})

test('只取消指定的制卡任务，同期批改可完成，重试使用新 ID', async () => {
  const { tasks, saved, updates } = fixture(async payload => 'tools' in payload ? cards : feedback)
  const first = job()
  const second = answer()
  const pending = tasks.run(first)
  const grading = tasks.run(second)
  tasks.cancel(first.taskId)
  expect(await pending).toMatchObject({ type: 'cancelled', taskId: first.taskId })
  expect(await grading).toMatchObject({ type: 'completed', taskId: second.taskId, method: 'answer.grade' })
  expect(saved).toHaveLength(0)
  expect(updates.map(event => event.type)).toEqual(['started', 'started'])
  expect(await tasks.run(job())).toMatchObject({ type: 'completed' })
  expect(saved).toHaveLength(2)
})
