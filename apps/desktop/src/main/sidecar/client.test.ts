import { expect, test, vi } from 'vitest'
import samples from '../../../../../tests/fixtures/agent-v1.json'
import { sectionTools } from '../agent-tools'
import { gradeInput, validateFeedback, generateInput, validateCards, type Complete, type Generated } from './contract'
import { createPythonAgent } from './client'
import { agentCommand } from './transport'
import { createAgentTasks } from '../agent-tasks'

const command = agentCommand(false, process.cwd())
test('Python 仅请求一次当前卡片，批改不开放工具', async () => {
  const agent = createPythonAgent(command)
  try {
    const input = gradeInput.parse(samples.grade.input)
    for (const response of samples.grade.replies) {
      const requests: object[] = []
      const complete = async (payload: object) => {
        requests.push(payload)
        return { content: JSON.stringify(response) }
      }
      const signal = new AbortController().signal
      const result = await agent.grade(input, complete, signal, crypto.randomUUID())
      const { front, back, response: answer } = input
      expect(requests).toEqual([{ messages: [
        { role: 'system', content: expect.any(String) },
        { role: 'user', content: JSON.stringify({ front, back, response: answer }) }
      ] }])
      expect(validateFeedback(result)).toEqual(response.verdict === 'uncertain'
        ? { ...response, suggestedRating: null } : response)
    }
  } finally {
    await agent.close()
  }
})

test('Python 制卡回传工具结果，宿主限制工具、轮数与降级', async () => {
  const agent = createPythonAgent(command)
  const input = generateInput.parse(samples.generate.input)
  const run = async (complete: Complete) => {
    const tools = sectionTools(input.section, { decks: [], cards: [] })
    return validateCards(await agent.generate(input, complete, tools,
      new AbortController().signal, crypto.randomUUID()), input.section)
  }
  const call = (name: string, args = '{}') => ({ id: name, function: { name, arguments: args } })
  const answer = { content: JSON.stringify(samples.generate.replies[0]) }
  try {
    let requests = 0
    expect(await run(async payload => {
      if (!requests++) return { tool_calls: [call('list_decks'), call('read_document')] }
      expect(payload).toMatchObject({ messages: [
        {}, {}, { role: 'assistant' }, { tool_call_id: 'list_decks' },
        { tool_call_id: 'read_document', content: JSON.stringify(input.section) }
      ] })
      return answer
    })).toEqual(samples.generate.replies[0].cards)
    for (const item of [call('delete_card'), call('read_document', '{"id":"other"}'), call('list_decks')]) {
      await expect(run(async () => ({ tool_calls: [item] }))).rejects.toThrow()
    }
    let count = 0
    await expect(run(async () => ({
      tool_calls: [call('search_cards', JSON.stringify({ keyword: String(count++) }))]
    }))).rejects.toThrow('5 步')
    expect(count).toBe(5)
    expect(await run(async payload => {
      if ('tools' in payload) throw new Error('HTTP 422')
      return answer
    })).toHaveLength(1)
    const unauthorized = vi.fn().mockRejectedValue(new Error('HTTP 401'))
    await expect(run(unauthorized)).rejects.toThrow('401')
    expect(unauthorized).toHaveBeenCalledTimes(1)
  } finally {
    await agent.close()
  }
})

test('并行批改先完成，只中断指定制卡请求，忽略迟到结果', async () => {
  const agent = createPythonAgent(command)
  const controller = new AbortController()
  const input = generateInput.parse(samples.generate.input)
  let started!: (signal: AbortSignal) => void
  const active = new Promise<AbortSignal>(resolve => { started = resolve })
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  try {
    const pending = agent.generate(input, async (_, signal) => {
      started(signal)
      await blocked
      return { content: JSON.stringify(samples.generate.replies[0]) }
    }, sectionTools(input.section, { decks: [], cards: [] }), controller.signal, crypto.randomUUID())
    const signal = await active
    const grade = () => agent.grade(gradeInput.parse(samples.grade.input),
      async () => ({ content: JSON.stringify(samples.grade.replies[0]) }),
      new AbortController().signal, crypto.randomUUID())
    expect(await grade()).toEqual(samples.grade.replies[0])
    controller.abort()
    expect(signal.aborted).toBe(true)
    await expect(pending).rejects.toThrow()
    release()
    expect(await grade()).toEqual(samples.grade.replies[0])
  } finally {
    release()
    await agent.close()
  }
})

test('逐段保存并发送进度，无效引用中止后续写入', async () => {
  const agent = createPythonAgent(command)
  const { input, replies, invalid } = samples.generate
  const task = { version: 1, taskId: crypto.randomUUID(), method: 'cards.generate',
    documentId: 'a'.repeat(64), preferred: '', instruction: input.instruction }
  try {
    const events: unknown[] = []
    const saved: Generated[][] = []
    const responses = [...replies, invalid]
    const tasks = createAgentTasks({
      content: () => samples.grade.input, read: () => ({ decks: [], cards: [] }),
      documents: { get: () => ({ id: task.documentId, title: '示例',
        sections: responses.map(() => input.section) }) },
      drafts: { batch: () => ({ completed: 0 }), save: (_, __, cards) => saved.push(cards) }
    }, async () => ({ content: JSON.stringify(responses.shift()) }), update => events.push(update), agent)
    expect(await tasks.run(task)).toMatchObject({ type: 'failed', code: 'model' })
    expect(saved).toEqual(replies.map(reply => reply.cards))
    expect(events).toMatchObject([
      { type: 'started' },
      { type: 'progress', completed: 1, total: 3 },
      { type: 'progress', completed: 2, total: 3 }
    ])
  } finally {
    await agent.close()
  }
})

test('缺少 Python 程序时直接失败，不发模型请求', async () => {
  const agent = createPythonAgent({ file: '/nonexistent/remna-agent', args: [] })
  const complete = vi.fn()
  try {
    await expect(agent.grade(gradeInput.parse(samples.grade.input), complete,
      new AbortController().signal, crypto.randomUUID())).rejects.toThrow('Python')
    expect(complete).not.toHaveBeenCalled()
  } finally {
    await agent.close()
  }
})
