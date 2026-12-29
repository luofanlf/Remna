import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createAgentTasks } from './agent-tasks'
import { openLibrary } from './database'
import { candidates, model } from './scheduler'
import { startBackend } from './sidecar/backend'
import { agentCommand } from './sidecar/transport'
import { createPythonAgent } from './sidecar/client'
import { splitText } from '../shared/document'
import { dueCards, practiceCards } from '../shared/queue'
import sample from '../../../../tests/fixtures/agent-v1.json'
import archive from '../../../../tests/fixtures/m7/remna-1.json'
import schedule from '../../../../tests/fixtures/m7/fsrs.json'
import taskTrace from '../../../../tests/fixtures/m7/task-trace.json'

const clock = Date.parse('2026-12-15T23:59:30+08:00')
const tables = ['decks', 'cards', 'memory_states', 'review_logs', 'practice_logs',
  'documents', 'completed_sections', 'drafts']
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remna-m7-'))
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  let counter = 0
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() =>
    `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`)
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

// Compare the logical Remna/1 body, not gzip metadata. Read through the real exporter.
function exportBody(library: ReturnType<typeof openLibrary>, name = 'snapshot.remna') {
  const path = join(dir, name)
  library.exportTo(path)
  const [version, digest, body] = gunzipSync(readFileSync(path)).toString('utf8').split('\n')
  expect(version).toBe('Remna/1')
  expect(digest).toBe(createHash('sha256').update(body).digest('hex'))
  const snapshot = JSON.parse(body)
  expect(Object.keys(snapshot)).toEqual(tables)
  return snapshot
}

test('M7 · 新库、v3 旧加练记录和六次迁移可在临时目录重放', () => {
  const empty = openLibrary(join(dir, 'empty.sqlite'))
  try {
    expect(empty.read()).toEqual({ cards: [], decks: [] })
    expect(exportBody(empty)).toEqual(Object.fromEntries(tables.map(name => [name, []])))
  } finally { empty.close() }

  const file = join(dir, 'legacy.sqlite')
  const db = new Database(file)
  try {
    db.exec(readFileSync(new URL('../../../../tests/fixtures/m7/legacy-v3.sql', import.meta.url), 'utf8'))
  } finally { db.close() }

  const upgraded = openLibrary(file)
  try {
    expect(exportBody(upgraded).practice_logs).toEqual([
      { attempt_id: 'p', card_id: 'c', practiced_at: 3, card_revision: 1, grading: null }
    ])
    expect(upgraded.read().cards[0]).toMatchObject({ lastStudied: 3, dueAt: null })
  } finally { upgraded.close() }
  const check = new Database(file, { readonly: true })
  try {
    expect(check.pragma('user_version', { simple: true })).toBe(6)
    expect(check.pragma('foreign_key_check')).toEqual([])
  } finally { check.close() }
})

test('M7 · 固定时钟下的新卡、学习、逾期、重学与连续复习四档候选', () => {
  let now = clock
  let state: string | null = null
  const turns = []
  for (const selected of [3, 3, 1, 3, 4]) {
    const options = candidates(state, now)
    expect(options.map(o => o.grade)).toEqual([1, 2, 3, 4])
    turns.push({ now, selected, options: options.map(o => ({ ...o, state: JSON.parse(o.state) })) })
    const next = options[selected - 1]
    state = next.state
    // The third review is deliberately overdue by two days.
    now = next.dueAt + (turns.length === 2 ? 2 * 86_400_000 : 0)
  }
  expect({ model, initial: null, turns }).toStrictEqual(schedule)
})

test.each([
  { route: 'M7', exchange: '' },
  { route: '8C · M7 → Python v2 → M7', exchange: 'migration-v2' }
])('$route · 迁移分类、复习确认、浏览与加练隔离、八表备份恢复', async ({ exchange }) => {
  const library = openLibrary(join(dir, 'source.sqlite'))
  const restored = openLibrary(join(dir, 'restored.sqlite'))
  try {
    library.write({ op: 'createDeck', name: 'Redis' })
    const [from, to] = library.write({ op: 'createDeck', name: '复习' }).decks
    const [card] = library.write({ op: 'addCard', deckId: from.id, front: 'RDB？', back: '快照' }).cards
    const [moved] = library.write({ op: 'deleteDeck', id: from.id, moveTo: to.id }).cards
    expect(moved).toMatchObject({ id: card.id, deckId: to.id, revision: 2 })
    expect(() => library.content(card)).toThrow('更改')
    const preview = library.preview(moved)
    const confirm = { op: 'rate', attempt: preview.attempt, grade: 3 } as const
    library.write(confirm)
    library.write(confirm)
    const before = exportBody(library)
    expect(before.review_logs).toHaveLength(1)
    expect(before.memory_states[0].due_at).toBe(preview.choices[2].dueAt)
    expect(library.content(moved).back).toBe('快照')
    expect(exportBody(library)).toEqual(before)
    for (let i = 0; i < 2; i++) {
      library.write({ op: 'practice', id: moved.id, revision: moved.revision,
        attempt: crypto.randomUUID(), grade: 1 })
    }
    const practiced = exportBody(library)
    expect(practiced.practice_logs).toHaveLength(2)
    expect(practiced.memory_states).toEqual(before.memory_states)
    expect(practiced.review_logs).toEqual(before.review_logs)

    const note = { title: '持久化', sections: splitText('Redis 📚\r\n\r\nAOF 记录写命令。') }
    const { source } = library.documents.add(note)
    expect(library.documents.add(note)).toEqual({ source, existing: true })
    library.drafts.save(source.id, 0, ['AOF 记录什么？', 'AOF 的用途？'].map(front =>
      ({ front, back: '写命令', category: to.name, quote: '记录写命令' })))
    const [draft] = library.drafts.batch(source.id).cards
    const accept = { op: 'accept' as const, documentId: source.id, cards: [{ ...draft, back: '记录写命令' }] }
    library.write(accept)
    const { cards } = library.write(accept)
    expect(cards).toHaveLength(2)
    expect(library.drafts.batch(source.id).cards).toHaveLength(1)
    expect(dueCards(cards, clock).map(c => c.front)).toEqual([draft.front])
    expect(practiceCards(cards).map(c => c.front)).toEqual([draft.front, card.front])
    if (exchange) mkdirSync(join(dir, exchange))
    const name = join(exchange, 'library.remna')
    const file = join(dir, name)
    const body = exportBody(library, name)
    expect(body).toStrictEqual(archive)
    if (exchange) {
      const backend = await startBackend(agentCommand(false, process.cwd()), dir)
      try {
        await backend.request('backup.restore', { confirm: true })
        // A missing v2 export must fail rather than silently reusing M7's input.
        renameSync(file, join(dir, 'original.remna'))
        await backend.request('backup.export')
      } finally { await backend.close() }
    }
    expect(restored.restoreFrom(file, join(dir, 'before.remna'))).toBe(2)
    expect(exportBody(restored)).toStrictEqual(body)
    expect(restored.read()).toEqual(library.read())
    expect(restored.drafts.citation(cards.find(c => c.front === draft.front)!.id))
      .toMatchObject({ quote: '记录写命令', location: '第 1 段起' })
  } finally {
    restored.close()
    library.close()
  }
})

test('M7 · 真实 Python 循环、空段提交、引文错误后重启续跑、单卡批改', async () => {
  const file = join(dir, 'agent.sqlite')
  const trace: unknown[] = []
  const responses = [
    { tool_calls: ['list_decks', 'read_document'].map((name, i) =>
      ({ id: 'call-' + i, function: { name, arguments: '{}' } })) },
    ...[sample.generate.replies[1], sample.generate.invalid, sample.generate.replies[0],
      sample.grade.replies[1]].map(reply => ({ content: JSON.stringify(reply) }))
  ]
  for (const retry of [false, true]) {
    const library = openLibrary(file)
    const agent = createPythonAgent(agentCommand(false, process.cwd()))
    try {
      const { source } = library.documents.add({ title: '示例', sections: [
        { location: '第 1 页', text: '目录' }, sample.generate.input.section
      ] })
      const tasks = createAgentTasks(library, async payload => {
        const { messages, tools } = payload as {
          messages: { role: string; content: string; tool_call_id?: string }[]
          tools?: { function: { name: string } }[]
        }
        const reply = responses.shift()
        if (!reply) throw new Error('unexpected model request')
        trace.push({
          input: JSON.parse(messages[1].content),
          tools: tools?.map(t => t.function.name) ?? [],
          results: messages.filter(m => m.role === 'tool').map(m =>
            ({ id: m.tool_call_id, value: JSON.parse(m.content) })),
          reply
        })
        return reply
      }, event => {
        if (event.type === 'progress') {
          expect(library.drafts.batch(source.id).completed).toBe(event.completed)
        }
        trace.push(event)
      }, agent)
      const generation = await tasks.run({
        method: 'cards.generate', version: 1, taskId: crypto.randomUUID(),
        documentId: source.id, preferred: '', instruction: sample.generate.input.instruction
      })
      trace.push(generation)
      const batch = library.drafts.batch(source.id)
      if (!retry) {
        expect(generation).toMatchObject({ type: 'failed', code: 'model' })
        expect(batch).toEqual({ completed: 1, cards: [] })
        continue
      }
      expect(generation.type).toBe('completed')
      expect(batch.completed).toBe(2)
      expect(batch.cards).toHaveLength(1)
      const [created] = library.write({ op: 'accept', documentId: source.id, cards: batch.cards }).cards
      const before = exportBody(library)
      const grading = await tasks.run({ method: 'answer.grade', version: 1, taskId: crypto.randomUUID(),
        card: { id: created.id, revision: created.revision }, response: sample.grade.input.response })
      trace.push(grading)
      expect(grading).toMatchObject({ type: 'completed', feedback: { suggestedRating: null } })
      expect(exportBody(library)).toEqual(before)
    } finally {
      await agent.close()
      library.close()
    }
  }
  expect(responses).toHaveLength(0)
  expect(trace).toStrictEqual(taskTrace)
})
