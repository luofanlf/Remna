import { expect, test } from 'vitest'
import samples from '../../../../../tests/fixtures/agent-v1.json'
import { sectionTools } from '../agent-tools'
import { gradeInput, validateFeedback, generateInput, validateCards, type Complete } from '../../agent/contract'
import { typescriptRuntime } from '../../agent/runtime'
import { createRuntime } from './runtime'
import { agentCommand } from './transport'

const command = agentCommand(false, process.cwd())
test('使用相同模型回复，Python 批改只请求一次当前卡片，与本地反馈一致', async () => {
  const agent = createRuntime('python-grade', command)
  try {
    const input = gradeInput.parse(samples.grade.input)
    for (const response of samples.grade.replies) {
      const requests: object[] = []
      const complete = async (payload: object) => {
        requests.push(payload)
        return { content: JSON.stringify(response) }
      }
      const signal = new AbortController().signal
      const expected = await typescriptRuntime.grade(input, complete, signal)
      const result = await agent.runtime.grade(input, complete, signal, crypto.randomUUID())
      expect(validateFeedback(result)).toEqual(expected)
      expect(requests).toEqual([requests[0], requests[0]])
    }
  } finally {
    await agent.close()
  }
})

test('Python 制卡回传工具结果，宿主限制工具、轮数与降级', async () => {
  const agent = createRuntime('python', command)
  const input = generateInput.parse(samples.generate.input)
  const run = async (complete: Complete) => {
    const tools = sectionTools(input.section, { decks: [], cards: [] })
    return validateCards(await agent.runtime.generate(input, complete, tools,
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
  } finally {
    await agent.close()
  }
})

test('并行批改先完成，只中断指定制卡请求，忽略迟到结果', async () => {
  const agent = createRuntime('python', command)
  const controller = new AbortController()
  const input = generateInput.parse(samples.generate.input)
  let started!: (signal: AbortSignal) => void
  const active = new Promise<AbortSignal>(resolve => { started = resolve })
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  try {
    const pending = agent.runtime.generate(input, async (_, signal) => {
      started(signal)
      await blocked
      return { content: JSON.stringify(samples.generate.replies[0]) }
    }, sectionTools(input.section, { decks: [], cards: [] }), controller.signal, crypto.randomUUID())
    const signal = await active
    const grade = () => agent.runtime.grade(gradeInput.parse(samples.grade.input),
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
