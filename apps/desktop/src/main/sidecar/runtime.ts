import { z } from 'zod'
import type { AgentRuntime } from '../../agent/contract'
import { TaskError } from '../../agent/error'
import { typescriptRuntime } from '../../agent/runtime'
import { createSidecar, type agentCommand } from './transport'

const firstMessages = z.tuple([
  z.strictObject({ role: z.literal('system'), content: z.string().max(4000) }),
  z.strictObject({ role: z.literal('user'), content: z.string() })
])
const gradeRequest = z.strictObject({ messages: firstMessages })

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
        const { messages } = gradeRequest.parse(params)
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
  const runtime: AgentRuntime = mode === 'python-grade' || mode === 'python'
    ? { ...typescriptRuntime, grade } : typescriptRuntime
  return { runtime, close: client.close }
}
