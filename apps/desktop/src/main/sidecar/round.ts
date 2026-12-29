import type { Complete } from './contract'
import { TaskError } from '../task-error'

export async function completeRound(complete: Complete, messages: object[], tools: object[],
  step: number, signal: AbortSignal) {
  signal.throwIfAborted()
  if (step >= 5) throw new TaskError('已达到 5 步制卡上限')
  if (JSON.stringify(messages).length > 32000) throw new TaskError('已达到单段上下文上限')
  let reply
  try {
    reply = await complete({ messages, tools }, signal)
  } catch (error) {
    if (step || !(error instanceof Error) || !/HTTP (400|422|501)$/.test(error.message)) throw error
    signal.throwIfAborted()
    reply = await complete({ messages }, signal)
  }
  signal.throwIfAborted()
  const calls = reply.tool_calls ?? []
  if (calls.length > 6) throw new TaskError('工具调用过多')
  if (new Set(calls.map(call => call.id)).size !== calls.length) throw new TaskError('工具调用编号重复')
  if (calls.length && step === 4) throw new TaskError('已达到 5 步制卡上限')
  return reply
}
