import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { TaskError } from '../task-error'
import { type agentCommand, maxFrame, openRpcTransport } from './transport'

const ready = z.strictObject({ instanceId: z.string().min(1), status: z.literal('ready') })
const hello = ready.extend({
  version: z.literal(2), maxFrame: z.literal(maxFrame), methods: z.array(z.string().min(1))
})

// Never forward the server's message, which may include private request data.
export class BackendRpcError extends Error {
  constructor(readonly code: number) {
    super('本地后端拒绝了请求')
  }
}

// M8 rehearsal only. The caller owns the isolated directory and the process lifetime.
export async function startBackend(command: ReturnType<typeof agentCommand>, dataDir: string, timeoutMs = 20000) {
  if (!isAbsolute(dataDir)) throw new TaskError('需要绝对数据目录', 'state')
  const rpc = openRpcTransport({
    file: command.file, args: [...command.args, '--backend-v2', '--data-dir', dataDir]
  }, code => new BackendRpcError(code))

  try {
    const result = hello.safeParse(await rpc.request('initialize', { version: 2 }, timeoutMs))
    if (!result.success || !result.data.methods.includes('health') || !result.data.methods.includes('shutdown')) {
      throw new TaskError('本地后端版本或能力不兼容', 'state')
    }
    const { instanceId, methods } = result.data
    let closing: Promise<void> | undefined

    async function request(method: string, params: Record<string, unknown> = {}, timeout = 5000) {
      if (closing || rpc.stopped) throw new TaskError('本地后端已关闭', 'state')
      if (method === 'initialize' || method === 'shutdown' || !methods.includes(method)) {
        throw new TaskError('本地后端不支持此操作', 'state')
      }
      if ('instanceId' in params) throw new TaskError('请求不能指定后端实例', 'state')
      const value = await rpc.request(method, { ...params, instanceId }, timeout)
      if (method === 'health') {
        const status = ready.safeParse(value)
        if (!status.success || status.data.instanceId !== instanceId) {
          rpc.stop()
          throw new TaskError('后端实例或状态不匹配', 'state')
        }
      }
      return value
    }
    return {
      instanceId, methods: Object.freeze(methods), request,
      health: () => request('health'),
      close: () => closing ??= rpc.close({ instanceId })
    }
  } catch (error) {
    rpc.stop()
    await rpc.close()
    throw error
  }
}
