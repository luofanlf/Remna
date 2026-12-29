import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { Duplex } from 'node:stream'
import { z } from 'zod'
import { TaskError } from '../task-error'

export const maxFrame = 4 * 1024 * 1024
const envelope = { jsonrpc: z.literal('2.0'), id: z.string().min(1).max(128) }
const frame = z.union([
  z.strictObject({ jsonrpc: envelope.jsonrpc, method: z.literal('task.event'), params: z.unknown() }),
  z.strictObject({ ...envelope, result: z.json() }),
  z.strictObject({ ...envelope, error: z.object({ code: z.int(), message: z.string() }) }),
  z.strictObject({ ...envelope, method: z.string(), params: z.record(z.string(), z.unknown()) })
])
const hello = z.strictObject({ version: z.literal(1), methods: z.array(z.string()) })
const unavailable = () => new TaskError('Python 助手连接中断，请重试', 'state')

export function agentCommand(packaged: boolean, root: string) {
  return packaged
    ? { file: join(root, 'remna-agent/remna-agent'), args: [] }
    : { file: process.env.REMNA_PYTHON || '/usr/bin/python3',
        args: ['-I', '-B', '-S', join(root, '../agent/agent.py')] }
}

type Command = ReturnType<typeof agentCommand>
interface TaskObserver {
  event(value: unknown): void
  disconnect(error: Error): void
}
type Reverse = (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
interface Pending {
  finish(error?: unknown, result?: unknown): void
  reverse?: Reverse
  callId?: string
  taskId?: string
  controller: AbortController
  reverseIds: Set<string>
  responding: boolean
}

export function openRpcTransport(command: Command, rpcError: (code: number) => Error = unavailable,
  withCredentials = false) {
  if (!isAbsolute(command.file)) throw unavailable()
  const child = spawn(command.file, command.args, {
    cwd: '/', env: { LANG: 'en_US.UTF-8' }, stdio: withCredentials ? ['pipe', 'pipe', 'ignore', 'pipe'] : ['pipe', 'pipe', 'ignore']
  })
  // Both stdio layouts always open pipes for stdin and stdout.
  const stdin = child.stdin!
  const stdout = child.stdout!
  const credentials = child.stdio[3] instanceof Duplex ? child.stdio[3] : undefined
  credentials?.on('error', () => credentials.destroy())
  const pending = new Map<string, Pending>()
  let observer: TaskObserver | undefined
  let stopped = false
  let buffer = Buffer.alloc(0)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))

  function stop(error = unavailable()) {
    if (stopped) return
    stopped = true
    for (const rpc of pending.values()) rpc.finish(error)
    observer?.disconnect(error)
    observer = undefined
    credentials?.destroy()
    stdin.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  function send(fields: object) {
    if (stopped || stdin.writableEnded) return
    const line = JSON.stringify({ jsonrpc: '2.0', ...fields })
    if (Buffer.byteLength(line) > maxFrame) return stop()
    stdin.write(line + '\n')
  }

  function receive(value: unknown) {
    const message = frame.parse(value)
    if (!('id' in message)) {
      if (!observer) return stop()
      return observer.event(message.params)
    }
    const { id } = message
    if ('method' in message) {
      const { taskId, callId, ...params } = message.params
      const rpc = typeof callId === 'string' && [...pending.values()].find(item => item.callId === callId)
      if (!rpc || !rpc.reverse || rpc.taskId !== taskId) {
        send({ id, error: { code: -32601, message: 'Unavailable' } })
        return
      }
      if (rpc.responding || rpc.reverseIds.has(id)) return rpc.finish(unavailable())
      rpc.responding = true
      rpc.reverseIds.add(id)
      const signal = rpc.controller.signal
      void rpc.reverse(message.method, params, signal).then(result => {
        rpc.responding = false
        if (!signal.aborted) send({ id, result })
      }).catch(error => rpc.finish(error))
      return
    }
    const rpc = pending.get(id)
    if (rpc?.responding) rpc.finish(unavailable())
    else if ('error' in message) rpc?.finish(rpcError(message.error.code))
    else rpc?.finish(undefined, message.result)
  }

  child.on('error', () => stop())
  child.on('exit', () => stop())
  stdin.on('error', () => stop())
  stdout.on('error', () => stop())
  stdout.on('end', () => stop())
  stdout.on('data', (chunk: Buffer) => {
    try {
      buffer = Buffer.concat([buffer, chunk])
      let end
      while ((end = buffer.indexOf(10)) >= 0) {
        if (end > maxFrame) return stop()
        const line = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end))
        buffer = buffer.subarray(end + 1)
        receive(JSON.parse(line))
      }
      if (buffer.length > maxFrame) stop()
    } catch {
      stop()
    }
  })

  function request(method: string, params: object, timeout: number, call?: {
    taskId: string; signal: AbortSignal; reverse: Reverse
  }) {
    return new Promise<unknown>((resolve, reject) => {
      if (stopped) return reject(unavailable())
      call?.signal.throwIfAborted()
      const id = randomUUID()
      const callId = call ? randomUUID() : undefined
      const controller = new AbortController()
      const timer = setTimeout(() => stop(new TaskError('Python 助手响应超时，请重试', 'state')), timeout)
      function cancel() {
        finish(call?.signal.reason)
      }
      function finish(error?: unknown, result?: unknown) {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        call?.signal.removeEventListener('abort', cancel)
        controller.abort()
        if (error !== undefined) {
          if (call) send({ method: 'task.cancel', params: { taskId: call.taskId, callId } })
          reject(error)
        } else resolve(result)
      }
      pending.set(id, { finish, controller, callId, responding: false, reverseIds: new Set(),
        taskId: call?.taskId, reverse: call?.reverse })
      call?.signal.addEventListener('abort', cancel, { once: true })
      send({ id, method, params: call ? { ...params, taskId: call.taskId, callId } : params })
    })
  }

  return {
    credentials, request, stop, closed, get stopped() { return stopped },
    observeTasks(listener: TaskObserver) {
      if (stopped || observer) throw unavailable()
      observer = listener
    },
    async close(params: object = {}) {
      if (!stopped) {
        void request('shutdown', params, 1000).catch(() => stop())
        stdin.end()
        const timer = setTimeout(() => stop(), 1200)
        await closed
        clearTimeout(timer)
      } else await closed
    }
  }
}

function connect(command: Command) {
  const rpc = openRpcTransport(command)
  const ready = rpc.request('initialize', { version: 1 }, 5000).then(result => {
    const parsed = hello.safeParse(result)
    if (!parsed.success) throw new TaskError('Python 助手版本不兼容', 'state')
    return parsed.data.methods
  }).catch(error => {
    rpc.stop()
    throw error
  })
  return { ready, request: rpc.request, close: rpc.close, get stopped() { return rpc.stopped } }
}

export function createSidecar(command: Command) {
  let connection: ReturnType<typeof connect> | undefined
  let closing = false
  return {
    async start(signal?: AbortSignal) {
      signal?.throwIfAborted()
      if (closing) throw unavailable()
      if (!connection || connection.stopped) connection = connect(command)
      const current = connection
      // A cancelled caller must not cancel another caller's handshake.
      const methods = signal ? await new Promise<string[]>((resolve, reject) => {
        const cancel = () => reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        current.ready.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
      }) : await current.ready
      if (closing || current.stopped) throw unavailable()
      return { methods, request: current.request }
    },
    async close() {
      if (closing) return
      closing = true
      await connection?.close()
    }
  }
}
