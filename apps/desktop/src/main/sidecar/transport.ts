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
])
const unavailable = () => new TaskError('本地后端连接中断，请重试', 'state')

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
type Finish = (error?: unknown, result?: unknown) => void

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
  const pending = new Map<string, Finish>()
  let observer: TaskObserver | undefined
  let stopped = false
  let buffer = Buffer.alloc(0)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))

  function stop(error = unavailable()) {
    if (stopped) return
    stopped = true
    for (const finish of pending.values()) finish(error)
    observer?.disconnect(error)
    observer = undefined
    credentials?.destroy()
    stdin.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  function receive(value: unknown) {
    const message = frame.parse(value)
    if (!('id' in message)) {
      if (!observer) return stop()
      return observer.event(message.params)
    }
    const finish = pending.get(message.id)
    if ('error' in message) finish?.(rpcError(message.error.code))
    else finish?.(undefined, message.result)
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

  function request(method: string, params: object, timeout: number) {
    return new Promise<unknown>((resolve, reject) => {
      if (stopped || stdin.writableEnded) return reject(unavailable())
      const id = randomUUID()
      const line = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      if (Buffer.byteLength(line) > maxFrame) return reject(new TaskError('请求超过大小限制', 'state'))
      const timer = setTimeout(() => stop(new TaskError('本地后端响应超时，请重试', 'state')), timeout)
      pending.set(id, (error, result) => {
        pending.delete(id)
        clearTimeout(timer)
        if (error !== undefined) reject(error)
        else resolve(result)
      })
      stdin.write(line + '\n')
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
