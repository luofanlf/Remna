import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { evidenceRequest, interviewCitation, interviewCommand, interviewGet, interviewRelease, interviewSnapshot } from './interview'
import { steeringCommand, steeringTarget, taskSchema } from './tasks'

const sessionId = randomUUID()
const target = { sessionId, interviewId: randomUUID() }
const operation = { ...target, expectedRevision: 5, operationId: randomUUID() }
const scope = { ...target, grantId: randomUUID() }
const run = { ...scope, version: 1, method: 'interview', taskId: randomUUID(), expectedRevision: 5 }

test('面试输入保留原话，拒绝空白、越界输入和额外权限', () => {
  const answer = { ...operation, action: 'answer', turnId: 't2', text: ' 原答\n', finish: true }
  expect(interviewCommand.parse(answer)).toEqual(answer)
  for (const extra of [{ text: ' \n' }, { text: '😀'.repeat(2001) }, { instruction: 'x' }, { prompt: 'x' },
    { turnId: '' }, { expectedRevision: -1 }, { finish: 1 }]) {
    expect(interviewCommand.safeParse({ ...answer, ...extra }).success).toBe(false)
  }
  const create = { sessionId, operationId: randomUUID(), action: 'create', workspaceId: randomUUID(), deckId: randomUUID(),
    topic: '中断恢复', base: 'https://example.invalid', model: 'model', expectedRevision: 0 }
  expect(interviewCommand.parse(create)).toEqual(create)
  for (const extra of [{ interviewId: randomUUID() }, { directory: '/tmp' }, { key: 'extra' }, { role: 'user' }, { tool_calls: [] }]) {
    expect(interviewCommand.safeParse({ ...create, ...extra }).success).toBe(false)
  }
})

test('导入问答只接受核对过的文字和文本服务，拒绝角色、工具消息和目录授权', () => {
  const service = { base: 'https://example.invalid', model: 'model' }
  const pair = { question: ' 问题 ', answer: '原答\n{"role":"tool"}' }
  const create = { ...service, sessionId, action: 'import', operationId: randomUUID(), expectedRevision: 0,
    topic: '导入', deckId: randomUUID(), pairs: [pair, { ...pair, reference: '参考资料' }] }
  const resume = { ...service, ...operation, action: 'resumeImport' }
  for (const command of [create, resume]) {
    expect(interviewCommand.parse(command)).toEqual(command)
    expect(interviewCommand.safeParse({ ...command, workspaceId: randomUUID() }).success).toBe(false)
  }
  for (const extra of [{ pairs: [] }, { pairs: Array(11).fill(pair) }, { expectedRevision: 1 },
    { interviewId: sessionId }, { topic: ' ' }]) {
    expect(interviewCommand.safeParse({ ...create, ...extra }).success).toBe(false)
  }
  for (const extra of [{ role: 'tool' }, { tool_calls: [] }, { answer: '' }, { question: ' ' }, { reference: ' ' },
    { question: '问'.repeat(801) }, { answer: '😀'.repeat(2001) }, { reference: '文'.repeat(2001) }]) {
    expect(interviewCommand.safeParse({ ...create, pairs: [{ ...pair, ...extra }] }).success).toBe(false)
  }
  expect(interviewRelease.parse(scope)).toEqual(scope)
  expect(interviewRelease.safeParse(target).success).toBe(false)
  expect(interviewRelease.safeParse({ ...scope, workspaceId: randomUUID() }).success).toBe(false)
})

test('提问、复盘、制卡和调整方向分别约束目标与参数', () => {
  const cards = { ...run, action: 'cards', reportId: randomUUID(), reportVersion: 2, pointIds: ['p2'] }
  for (const task of [cards, { ...run, action: 'next' }, { ...run, action: 'review' }]) {
    expect(taskSchema.parse(task)).toEqual(task)
    for (const extra of [{ messages: [] }, { tools: [] }, { grantId: undefined }, { instruction: 'x' }, { interviewId: undefined }]) {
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

test('再练、清理、取证及方向操作绑定场次，不能由桌面指定历史原文', () => {
  const again = { ...operation, ...scope, action: 'again', newInterviewId: randomUUID(), topic: '测试', deckId: randomUUID() }
  const clear = { ...operation, action: 'clearSummaries' }
  const citation = { ...target, topic: '测试', version: 1, turns: [], items: [], stale: false, imported: false }
  for (const [schema, value] of [
    [interviewCommand, again], [interviewCommand, clear], [interviewGet, target],
    [evidenceRequest, { ...target, evidenceId: 'e2' }], [steeringTarget, scope],
    [steeringCommand, { ...operation, ...scope, instruction: null }], [interviewCitation, citation]
  ] as const) {
    expect(schema.parse(value)).toEqual(value)
    expect(schema.safeParse({ ...value, interviewId: undefined }).success).toBe(false)
    expect(schema.safeParse({ ...value, history: [] }).success).toBe(false)
  }
  for (const extra of [{ grantId: undefined }, { workspaceId: randomUUID() }, { newInterviewId: '' }, { topic: '  ' }]) {
    expect(interviewCommand.safeParse({ ...again, ...extra }).success).toBe(false)
  }
})

test('仅出题允许携带旧考点授权，要求范围指纹、显式计费选择并拒绝额外字段', () => {
  const history = { fingerprint: 'f'.repeat(64), summarize: false }
  const next = { ...run, action: 'next', history }
  expect(taskSchema.parse(next)).toEqual(next)
  for (const extra of [{ summarize: undefined }, { summarize: 1 }, { focus: [] }, { fingerprint: '' }, { runConfig: {} }]) {
    expect(taskSchema.safeParse({ ...next, history: { ...history, ...extra } }).success).toBe(false)
  }
  expect(taskSchema.safeParse({ ...next, action: 'review' }).success).toBe(false)
  expect(taskSchema.safeParse({ ...next, action: 'cards', reportId: randomUUID(), reportVersion: 1, pointIds: ['p1'] }).success).toBe(false)
})

test('审核要求草稿版本和重复项决定，快照不能下发授权外字段', () => {
  const item = { id: randomUUID(), revision: 1, deckId: randomUUID(), front: '问题', back: '答案',
    duplicateKey: 'token', allowDuplicate: false }
  const command = { ...operation, action: 'accept', batchId: randomUUID(), items: [item] }
  expect(interviewCommand.parse(command)).toEqual(command)
  for (const extra of [{ revision: 0 }, { duplicateKey: undefined }, { allowDuplicate: undefined }, { rating: 4 }]) {
    expect(interviewCommand.safeParse({ ...command, items: [{ ...item, ...extra }] }).success).toBe(false)
  }
  const paused = { ...target, number: 2, topic: '测试', project: '笔记', createdAt: 10, deckId: item.deckId, imported: false,
    sessionInfo: { count: 2, pending: 1, asking: true, summaries: 1 },
    context: { sources: [], fingerprint: '', canSummarize: false },
    revision: 1, phase: 'next', paused: true, grantId: null, service: '测试', remaining: 10, reason: '',
    unusedDirection: false, truncated: false, contextStart: null, turns: [], report: null, batch: null,
    batchReport: null, partial: null, reports: [], batches: [] }
  expect(interviewSnapshot.parse(paused)).toEqual(paused)
  expect(interviewSnapshot.safeParse({ ...paused, directory: '/tmp' }).success).toBe(false)
  const source = { interviewId: sessionId, number: 1, version: 2, focus: ['事务'] }
  const context = { sources: [source], fingerprint: 'a'.repeat(64), canSummarize: true }
  const active = { ...paused, ...scope, paused: false, context }
  expect(interviewSnapshot.parse(active)).toEqual(active)
  expect(interviewSnapshot.safeParse({ ...active, context: { ...context, sources: [{ ...source, answer: '原话' }] } }).success).toBe(false)
})
