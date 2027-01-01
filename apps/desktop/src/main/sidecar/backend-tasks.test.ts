import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { reference } from '../../shared/library'
import type { Task, TaskUpdate } from '../../shared/tasks'
import { startBackend } from './backend'
import { agentCommand } from './transport'

const python = agentCommand(false, process.cwd())
const command = process.env.REMNA_TEST_BACKEND ? { file: process.env.REMNA_TEST_BACKEND, args: [] } : python
const feedback = { verdict: 'correct', covered: ['答案'], missing: [], errors: [], feedback: '正确', suggestedRating: 'good' }
const generate = (documentId: string): Task => ({
  version: 1, taskId: randomUUID(), method: 'cards.generate', documentId, preferred: '', instruction: ''
})
let dataDir: string
beforeEach(async () => { dataDir = await mkdtemp(join(tmpdir(), 'remna-tasks-')) })
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }) })

test('真实后端批改、分段制卡、失败脱敏、取消和断线均经同一任务接口', async () => {
  const backend = await startBackend(command, dataDir, undefined, {
    isEncryptionAvailable: () => true,
    encryptString: key => Buffer.from(key).reverse(),
    decryptString: value => value.reverse().toString()
  })
  let toolReplies = 0
  const modes: unknown[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { messages, tools, stream } = JSON.parse(Buffer.concat(chunks).toString())
    const input = JSON.parse(messages[1].content)
    if (input.response === '答案') modes.push(stream)
    if (input.response === 'wait') return
    if (input.response === 'fail') return res.writeHead(500).end('private provider body')
    let message
    if (tools && messages.length === 2) {
      message = { tool_calls: [{ id: 'read', type: 'function', function: { name: 'read_document', arguments: '{}' } }] }
    } else if (tools && messages.at(-1).role === 'tool') {
      toolReplies++
      const { text } = JSON.parse(messages.at(-1).content)
      const quote = text[0]
      const cards = [{ front: quote + '？', back: '回答', category: '测试', quote }]
      message = { content: JSON.stringify({ cards }) }
    } else message = { content: JSON.stringify(feedback) }
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('未监听回环地址')
    await backend.configure('text', { base: 'http://127.0.0.1:' + address.port, model: 'test', key: 'synthetic' })
    const deck = await backend.request('deck.create', { name: '测试' }) as { id: string }
    const card = reference.parse(await backend.request('card.create', { deckId: deck.id, front: '问题', back: '答案' }))
    const grade = (response: string): Task => ({ version: 1, taskId: randomUUID(), method: 'answer.grade', card, response })
    const doc = await backend.request('document.import', { title: '资料', text: '甲'.repeat(3800) + '乙' }) as { id: string }
    const task = generate(doc.id)
    const updates: TaskUpdate[] = []
    const [result, graded] = await Promise.all([
      backend.runTask(task, update => updates.push(update)),
      backend.runTask(grade('答案'))
    ])
    expect(graded).toMatchObject({ type: 'completed', method: 'answer.grade', feedback })
    expect(result).toEqual({ taskId: task.taskId, version: 1, type: 'completed', method: task.method })
    const id = { taskId: task.taskId, version: 1, method: task.method }
    expect(updates).toEqual([{ ...id, type: 'started' },
      { ...id, type: 'progress', completed: 1, total: 2 }, { ...id, type: 'progress', completed: 2, total: 2 }])
    expect(toolReplies).toBe(2)
    expect(await backend.request('draft.list', { documentId: doc.id })).toMatchObject({ completed: 2, total: 2 })
    const endpoint = { base: 'http://127.0.0.1:' + address.port, model: 'test' }
    await backend.configure('text', { ...endpoint, stream: false })
    expect(await backend.settings('text')).toEqual({ ...endpoint, hasKey: true, stream: false })
    expect(await backend.runTask(grade('答案'))).toMatchObject({ type: 'completed', feedback })
    await backend.configure('text', { ...endpoint, stream: true })
    expect(await backend.runTask(grade('答案'))).toMatchObject({ type: 'completed', feedback })
    expect(modes).toEqual([true, undefined, true])
    const failed = await backend.runTask(grade('fail'))
    expect(failed).toMatchObject({ type: 'failed', code: 'model' })
    expect(JSON.stringify(failed)).not.toContain('private provider body')

    const stalled = grade('wait')
    const requested = once(server, 'request')
    const pending = backend.runTask(stalled)
    await requested
    await expect(backend.runTask(stalled)).rejects.toThrow('已在使用')
    await backend.cancelTask(stalled.taskId)
    expect(await pending).toEqual({ version: 1, taskId: stalled.taskId, type: 'cancelled' })

    await backend.request('backup.export')
    const restoring = once(server, 'request')
    const interrupted = backend.runTask(grade('wait'))
    await restoring
    await backend.request('backup.restore', { confirm: true })
    expect(await interrupted).toMatchObject({ type: 'cancelled' })

    const last = once(server, 'request')
    const disconnected = expect(backend.runTask(grade('wait'))).rejects.toThrow('中断')
    await last
    await backend.close()
    await disconnected
  } finally {
    server.closeAllConnections()
    server.close()
    await backend.close()
  }
}, 15_000)

function scripted(events: string) {
  return { file: python.file, args: ['-I', '-B', '-S', '-c', `
import json
def send(**data):
    print(json.dumps(dict(jsonrpc="2.0", **data)), flush=True)
def expect(method, result):
    request = json.loads(input())
    assert request["method"] == method
    send(id=request["id"], result=result)
expect("initialize", dict(instanceId="test", version=2, status="ready", maxFrame=4194304, gradePreview=True,
                          methods=["health","shutdown","task.start","task.status","task.cancel"]))
start = json.loads(input())
task = start["params"]
identity = dict(taskId=task["taskId"], instanceId="test")
send(id=start["id"], result=dict(identity, accepted=True))
identity["kind"] = task["kind"]
def event(**state):
    send(method="task.event", params=dict(identity, **state))
${events}
`] }
}

test('过滤其他实例、重复和乱序事件，跳号时查询状态，终态只取一次', async () => {
  const backend = await startBackend(scripted(`
event(seq=1, type="started", instanceId="old")
event(seq=1, type="started")
event(seq=1, type="started")
event(seq=3, type="progress", completed=2, total=4)
expect("task.status", dict(identity, seq=4, type="progress", completed=3, total=4))
event(seq=2, type="progress", completed=1, total=4)
event(seq=5, type="completed")
event(seq=5, type="completed")
expect("task.status", dict(identity, seq=5, type="completed"))
expect("health", dict(instanceId="test", status="ready"))
expect("shutdown", None)
`), dataDir)
  try {
    const updates: TaskUpdate[] = []
    expect(await backend.runTask(generate('a'.repeat(64)), update => updates.push(update)))
      .toMatchObject({ type: 'completed' })
    expect(updates).toMatchObject([{ type: 'started' }, { type: 'progress', completed: 3, total: 4 }])
    expect(await backend.health()).toMatchObject({ status: 'ready' })
  } finally { await backend.close() }
})

test('面试复盘通过同一任务协议汇报进度和预算错误，不附带问答正文', async () => {
  const task: Task = { version: 1, method: 'interview', sessionId: randomUUID(), grantId: randomUUID(),
    action: 'review', interviewId: randomUUID(), expectedRevision: 9, taskId: randomUUID() }
  const backend = await startBackend(scripted(`
assert set(task) == {"instanceId", "taskId", "kind", "action", "sessionId", "interviewId", "grantId", "expectedRevision"}
assert task["kind"] == "interview" and task["action"] == "review"
event(seq=1, type="started")
event(seq=2, type="progress", completed=1, total=3)
event(seq=3, type="failed", code="model", reason="budget")
expect("task.status", dict(identity, seq=3, type="failed", code="model", reason="budget"))
expect("shutdown", None)
`), dataDir)
  try {
    const updates: TaskUpdate[] = []
    expect(await backend.runTask(task, update => updates.push(update)))
      .toMatchObject({ type: 'failed', message: expect.stringContaining('材料超出') })
    const id = { version: 1, method: 'interview', taskId: task.taskId }
    expect(updates).toEqual([{ ...id, type: 'started' }, { ...id, type: 'progress', completed: 1, total: 3 }])
  } finally { await backend.close() }
})

test('出题时只传已选范围的指纹与摘要许可，区分整理阶段与开始出题', async () => {
  const task: Task = { version: 1, method: 'interview', sessionId: randomUUID(), interviewId: randomUUID(),
    grantId: randomUUID(), action: 'next', expectedRevision: 9, taskId: randomUUID(),
    history: { fingerprint: 'a'.repeat(64), summarize: true } }
  const backend = await startBackend(scripted(`
assert task["sessionId"] == "${task.sessionId}" and task["interviewId"] == "${task.interviewId}"
assert task["history"] == {"fingerprint": "a"*64, "summarize": True}
event(seq=1, type="started")
event(seq=2, type="progress", completed=0, total=1)
event(seq=3, type="progress", completed=1, total=1)
event(seq=4, type="completed")
expect("task.status", dict(identity, seq=4, type="completed"))
expect("shutdown", None)
`), dataDir)
  try {
    const updates: TaskUpdate[] = []
    expect(await backend.runTask(task, update => updates.push(update))).toMatchObject({ type: 'completed' })
    expect(updates).toMatchObject([{ type: 'started' }, { type: 'progress', completed: 0, total: 1 },
      { type: 'progress', completed: 1, total: 1 }])
  } finally { await backend.close() }
})

test('拒绝非白名单通知、携带内容的事件和错实例终态', async () => {
  for (const script of [
    'send(method="model.complete", params={})',
    'event(seq=1, type="started", kind="answer.grade")',
    'event(seq=1, type="started", kind="unknown")',
    'event(seq=1, type="started", content="private")',
    'event(type="preview", kind="answer.grade", revision=1, preview={"verdict":"correct"})',
    'event(seq=1, type="completed")\nexpect("task.status", dict(identity, seq=1, type="completed", instanceId="other"))'
  ]) {
    const backend = await startBackend(scripted(script + '\ninput()'), dataDir)
    try {
      await expect(backend.runTask(generate('a'.repeat(64)))).rejects.toThrow(/中断|无效/)
    } finally { await backend.close() }
  }
})

test('批改预览只接受当前任务的新版本，不干扰正式序号或完成状态', async () => {
  const backend = await startBackend(scripted(`
assert task["preview"] is True
event(seq=1, type="started")
preview = dict(feedback="新", covered=["要点"], missing=[], errors=[])
event(type="preview", revision=1, instanceId="old", preview=preview)
event(type="preview", revision=3, preview=preview)
event(type="preview", revision=3, preview=preview)
event(type="preview", revision=2, preview=dict(preview, feedback="旧"))
event(seq=2, type="completed")
expect("task.status", dict(identity, seq=2, type="completed", feedback=dict(preview, feedback="正式",
       verdict="correct", suggestedRating="good")))
event(type="preview", revision=4, preview=preview)
expect("shutdown", None)
`), dataDir)
  try {
    const updates: TaskUpdate[] = []
    const result = await backend.runTask({ version: 1, taskId: randomUUID(), method: 'answer.grade',
      card: { id: randomUUID(), revision: 1 }, response: '答' }, update => updates.push(update))
    expect(result).toMatchObject({ type: 'completed', feedback: { feedback: '正式' } })
    expect(updates).toMatchObject([{ type: 'started' }, { type: 'preview', preview: { feedback: '新' } }])
  } finally { await backend.close() }
})
