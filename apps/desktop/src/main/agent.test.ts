import { expect, test, vi } from 'vitest'
import { generate as generateCards, grade, type Complete } from '../agent/runtime'
import { sectionTools } from './agent-tools'

const task = {
  section: { text: 'RDB 保存快照', location: '第 1 页' },
  version: 1 as const, preferred: '', instruction: ''
}
function generate(input: typeof task, complete: Complete, signal: AbortSignal) {
  return generateCards(input, complete, sectionTools(input.section, { decks: [], cards: [] }), signal)
}

const signal = new AbortController().signal
const content = JSON.stringify({ cards: [{ front: 'RDB？', back: '快照', category: 'Redis', quote: '快照' }] })
const call = (name: string, args = '{}') => ({
  id: name, type: 'function', function: { name, arguments: args }
})

test('按调用 ID 返回两次工具结果并验证引用', async () => {
  const complete = vi.fn().mockResolvedValueOnce({ tool_calls: [call('list_decks'), call('read_document')] })
    .mockResolvedValueOnce({ content })
  expect(await generate(task, complete, signal)).toHaveLength(1)
  expect(complete.mock.calls[1][0].messages.slice(-2).map((m: { tool_call_id: string }) => m.tool_call_id))
    .toEqual(['list_decks', 'read_document'])
  await expect(generate(task, async () => ({ content: content.replaceAll('快照', '日志') }), signal))
    .rejects.toThrow('原文')
})

test('工具越权、跨文档请求、重复、超预算及主动取消会停止', async () => {
  for (const item of [call('delete_card'), call('read_document', '{"id":"other"}'), call('list_decks')]) {
    await expect(generate(task, async () => ({ tool_calls: [item] }), signal)).rejects.toThrow()
  }
  let step = 0
  await expect(generate(task, async () => ({
    tool_calls: [call('search_cards', JSON.stringify({ keyword: String(step++) }))]
  }), signal)).rejects.toThrow('5 步')
  const cancelled = vi.fn()
  await expect(generate(task, cancelled, AbortSignal.abort())).rejects.toThrow()
  expect(cancelled).not.toHaveBeenCalled()
})

test('不支持工具的服务降级为文本出题，鉴权失败不会重复请求', async () => {
  const complete = vi.fn().mockRejectedValueOnce(new Error('HTTP 400')).mockResolvedValueOnce({ content })
  expect(await generate(task, complete, signal)).toHaveLength(1)
  expect(complete.mock.calls[1][0]).not.toHaveProperty('tools')
  const unauthorized = vi.fn().mockRejectedValue(new Error('HTTP 401'))
  await expect(generate(task, unauthorized, signal)).rejects.toThrow()
  expect(unauthorized).toHaveBeenCalledTimes(1)
})

test('运行时接受 JSON 输入，拒绝卡库、额外字段和未知版本', async () => {
  const complete = vi.fn()
  for (const extra of [{ version: 2 }, { library: {} }, { section: { ...task.section, path: '/file' } }]) {
    await expect(generate(JSON.parse(JSON.stringify({ ...task, ...extra })), complete, signal)).rejects.toThrow()
  }
  expect(complete).not.toHaveBeenCalled()
  const answer = { version: 1 as const, front: '问题', back: '答案', response: '回答' }
  const result = await grade(answer, async payload => {
    expect(payload).not.toHaveProperty('tools')
    return { content: JSON.stringify({
      verdict: 'correct', suggestedRating: null, covered: [], missing: [], errors: [], feedback: '正确'
    }) }
  }, signal)
  expect(result.suggestedRating).toBe('good')
})
