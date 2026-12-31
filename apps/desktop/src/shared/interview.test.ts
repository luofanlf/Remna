import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { interviewCommand, interviewSnapshot } from './interview'
import { steeringCommand, taskSchema } from './tasks'

const sessionId = randomUUID()
const operation = { sessionId, expectedRevision: 5, operationId: randomUUID() }
const scope = { sessionId, grantId: randomUUID() }
const run = { ...scope, version: 1, method: 'interview', taskId: randomUUID(), expectedRevision: 5 }

test('面试输入保留原话，拒绝空白、越界输入和额外权限', () => {
  const answer = { ...operation, action: 'answer', turnId: 't2', text: ' 原答\n', finish: true }
  expect(interviewCommand.parse(answer)).toEqual(answer)
  for (const extra of [{ text: ' \n' }, { text: '😀'.repeat(2001) }, { instruction: 'x' }, { prompt: 'x' },
    { turnId: '' }, { expectedRevision: -1 }, { finish: 1 }]) {
    expect(interviewCommand.safeParse({ ...answer, ...extra }).success).toBe(false)
  }
  const create = { ...operation, action: 'create', workspaceId: randomUUID(), deckId: randomUUID(),
    topic: '中断恢复', base: 'https://example.invalid', model: 'model', expectedRevision: 0 }
  expect(interviewCommand.parse(create)).toEqual(create)
  for (const extra of [{ directory: '/tmp' }, { key: 'extra' }, { role: 'user' }, { tool_calls: [] }]) {
    expect(interviewCommand.safeParse({ ...create, ...extra }).success).toBe(false)
  }
})

test('提问、复盘、制卡和调整方向分别约束目标与参数', () => {
  const cards = { ...run, action: 'cards', reportId: randomUUID(), reportVersion: 2, pointIds: ['p2'] }
  for (const task of [cards, { ...run, action: 'next' }, { ...run, action: 'review' }]) {
    expect(taskSchema.parse(task)).toEqual(task)
    for (const extra of [{ messages: [] }, { tools: [] }, { grantId: undefined }, { instruction: 'x' }]) {
      expect(taskSchema.safeParse({ ...task, ...extra }).success).toBe(false)
    }
  }
  for (const extra of [{ action: 'next' }, { pointIds: [] }, { reportId: undefined }, { reportVersion: 0 }]) {
    expect(taskSchema.safeParse({ ...cards, ...extra }).success).toBe(false)
  }
  const direction = { ...scope, ...operation, instruction: null }
  expect(steeringCommand.parse(direction)).toEqual(direction)
  expect(steeringCommand.safeParse({ ...direction, taskId: run.taskId }).success).toBe(false)
  expect(steeringCommand.safeParse({ ...direction, instruction: 'x'.repeat(501) }).success).toBe(false)
})

test('审核要求草稿版本和重复项决定，快照不能下发授权外字段', () => {
  const item = { id: randomUUID(), revision: 1, deckId: randomUUID(), front: '问题', back: '答案',
    duplicateKey: 'token', allowDuplicate: false }
  const command = { ...operation, action: 'accept', batchId: randomUUID(), items: [item] }
  expect(interviewCommand.parse(command)).toEqual(command)
  for (const extra of [{ revision: 0 }, { duplicateKey: undefined }, { allowDuplicate: undefined }, { rating: 4 }]) {
    expect(interviewCommand.safeParse({ ...command, items: [{ ...item, ...extra }] }).success).toBe(false)
  }
  const paused = { sessionId, topic: '测试', project: '笔记', createdAt: 10, deckId: item.deckId,
    revision: 1, phase: 'next', paused: true, grantId: null, service: '测试', remaining: 10, reason: '',
    unusedDirection: false, truncated: false, contextStart: null, turns: [], report: null, batch: null,
    batchReport: null, partial: null, reports: [], batches: [] }
  expect(interviewSnapshot.parse(paused)).toEqual(paused)
  expect(interviewSnapshot.safeParse({ ...paused, directory: '/tmp' }).success).toBe(false)
})
