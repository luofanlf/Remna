import { isDeepStrictEqual } from 'node:util'
import { completeRound } from '../../agent/round'
import { z } from 'zod'
import type { AgentRuntime, Reply } from '../../agent/contract'
import { TaskError } from '../../agent/error'
import { typescriptRuntime } from '../../agent/runtime'
import { createSidecar, type agentCommand } from './transport'

const firstMessages = z.tuple([
  z.strictObject({ role: z.literal('system'), content: z.string().max(4000) }),
  z.strictObject({ role: z.literal('user'), content: z.string() })
])
const initialRequest = z.strictObject({ messages: firstMessages })

export function createRuntime(mode: string | undefined, command: ReturnType<typeof agentCommand>) {
  const client = createSidecar(command)
  const grade: AgentRuntime['grade'] = async (input, complete, signal, taskId) => {
    const session = await client.start()
    if (!session.methods.includes('answer.grade')) throw new TaskError('Python 助手不支持批改', 'state')
    let requested = false
    let received = false
    const result = await session.request('answer.grade', { input }, 55_000, {
      taskId, signal,
      async reverse(method, params, abort) {
        if (method !== 'model.complete' || requested) throw new TaskError('批改请求越权')
        requested = true
        const { messages } = initialRequest.parse(params)
        const { front, back, response } = input
        if (messages[1].content !== JSON.stringify({ front, back, response })) throw new TaskError('批改内容不匹配')
        const reply = await complete({ messages }, abort)
        received = true
        return reply
      }
    })
    if (!received) throw new TaskError('批改响应无效')
    return result
  }
  const generate: AgentRuntime['generate'] = async (input, complete, access, signal, taskId) => {
    const session = await client.start()
    if (!session.methods.includes('section.generate')) throw new TaskError('Python 助手不支持制卡', 'state')
    const history: object[] = []
    let calls: NonNullable<Reply['tool_calls']> = []
    let round = 0
    let waiting = false
    let done = false
    const result = await session.request('section.generate', { input }, 285_000, {
      taskId, signal,
      async reverse(method, params, abort) {
        if (waiting || done) throw new TaskError('制卡请求次序无效')
        if (method === 'tool.call') {
          const { id } = z.strictObject({ id: z.string() }).parse(params)
          const call = calls.shift()
          if (!call || call.id !== id) throw new TaskError('工具调用编号无效')
          const content = JSON.stringify(access.execute(call.function.name, call.function.arguments))
          history.push({ role: 'tool', tool_call_id: id, content })
          return content
        }
        if (method !== 'model.complete' || calls.length) throw new TaskError('制卡请求越权')
        if (round === 0) {
          const { messages } = initialRequest.parse(params)
          const source = { preferred: input.preferred, request: input.instruction, section: input.section }
          if (messages[1].content !== JSON.stringify(source)) throw new TaskError('制卡片段不匹配')
          history.push(...messages)
        } else if (!isDeepStrictEqual(params, { messages: history })) {
          throw new TaskError('制卡上下文不匹配')
        }
        waiting = true
        const reply = await completeRound(complete, [...history], access.definitions, round++, abort)
        abort.throwIfAborted()
        waiting = false
        calls = [...(reply.tool_calls ?? [])]
        done = !calls.length
        if (!done) history.push({ ...reply, role: 'assistant' })
        return reply
      }
    })
    if (!done) throw new TaskError('制卡响应无效')
    return result
  }
  const runtime: AgentRuntime = mode === 'python' ? { generate, grade }
    : mode === 'python-grade' ? { ...typescriptRuntime, grade } : typescriptRuntime
  return { runtime, close: client.close }
}
