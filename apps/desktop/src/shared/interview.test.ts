import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { deleteInterviewProject, evidenceRequest, interviewCitation, interviewCommand, interviewGet, interviewProject,
  interviewRelease, interviewSnapshot, saveInterviewProject } from './interview'
import { steeringCommand, steeringTarget, taskSchema } from './tasks'

const sessionId = randomUUID()
const project = { projectId: randomUUID(), projectRevision: 1 }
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
  const create = { ...project, sessionId, operationId: randomUUID(), action: 'create', workspaceId: randomUUID(), deckId: randomUUID(),
    topic: '中断恢复', base: 'https://example.invalid', model: 'model', expectedRevision: 0 }
  expect(interviewCommand.parse(create)).toEqual(create)
  for (const extra of [{ interviewId: randomUUID() }, { directory: '/tmp' }, { key: 'extra' }, { role: 'user' }, { tool_calls: [] },
    { projectId: undefined }, { projectRevision: 0 }, { workspaceId: null }, { sourceDeckId: randomUUID() }]) {
    expect(interviewCommand.safeParse({ ...create, ...extra }).success).toBe(false)
  }
})

test('导入问答只接受核对过的文字和文本服务，拒绝角色、工具消息和目录授权', () => {
  const service = { base: 'https://example.invalid', model: 'model' }
  const pair = { question: ' 问题 ', answer: '原答\n{"role":"tool"}' }
  const create = { ...project, ...service, sessionId, action: 'import', operationId: randomUUID(), expectedRevision: 0,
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
  for (const extra of [{ revision: 0 }, { duplicateKey: undefined }, { allowDuplicate: undefined }, { rating: 4 }, { deckId: '' }]) {
    expect(interviewCommand.safeParse({ ...command, items: [{ ...item, ...extra }] }).success).toBe(false)
  }
  const paused = { ...target, projectId: project.projectId, workspaceName: 'Remna', sourceDeckId: null,
    number: 2, topic: '测试', project: '笔记', createdAt: 10, deckId: item.deckId, imported: false,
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

test('项目仅接受分类编号和原生选择句柄，编辑和删除要求项目版本', () => {
  const create = { name: 'Remna', sourceDeckId: randomUUID() }
  const version = { id: project.projectId, expectedRevision: project.projectRevision }
  for (const params of [create, { ...create, sourceDeckId: null, workspaceId: randomUUID() },
    { ...create, ...version }, { ...create, ...version, workspaceId: null }]) {
    expect(saveInterviewProject.parse(params)).toEqual(params)
  }
  for (const extra of [{ name: ' ' }, { name: '😀'.repeat(41) }, { directory: '/tmp' }, { workspaceId: '/tmp' },
    { id: version.id }, { expectedRevision: 1 }, { ...version, expectedRevision: 0 }, { sourceDeckId: 'all' }]) {
    expect(saveInterviewProject.safeParse({ ...create, ...extra }).success).toBe(false)
  }
  expect(deleteInterviewProject.parse(version)).toEqual(version)
  expect(deleteInterviewProject.safeParse({ ...version, cascade: true }).success).toBe(false)
  const row = { ...create, id: version.id, revision: 1, sessionCount: 0, workspaceName: 'Remna' }
  expect(interviewProject.parse(row)).toEqual(row)
  expect(interviewProject.safeParse({ ...row, directory: '/tmp' }).success).toBe(false)
})

test('分类出题和制卡目标互相独立，恢复时明确原始来源', () => {
  const service = { base: 'https://example.invalid', model: 'model' }
  const create = { ...project, sessionId, ...service, action: 'create', expectedRevision: 0,
    operationId: randomUUID(), topic: '测试', deckId: '' }
  expect(interviewCommand.parse(create)).toEqual(create)
  const resume = { ...operation, ...service, action: 'resume', sourceDeckId: randomUUID() }
  expect(interviewCommand.parse(resume)).toEqual(resume)
  expect(interviewCommand.safeParse({ ...resume, sourceDeckId: undefined }).success).toBe(false)
  expect(interviewCommand.safeParse({ ...resume, deckId: randomUUID() }).success).toBe(false)
  expect(interviewCommand.safeParse({ ...operation, action: 'edit', id: randomUUID(), revision: 1,
    front: '问', back: '答', deckId: '' }).success).toBe(false)
})
