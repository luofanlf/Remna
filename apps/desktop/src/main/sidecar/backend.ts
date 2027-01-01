import { randomUUID } from 'node:crypto'
import { lstat, open, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { probeResultSchema, type Kind, type Update } from '../../shared/ai'
import { TaskError } from '../task-error'
import { backendTasks } from './backend-tasks'
import { attachCredentials, type NativeStorage } from './credentials'
import { type agentCommand, maxFrame, openRpcTransport } from './transport'

const ready = z.strictObject({ instanceId: z.string().min(1), status: z.literal('ready') })
const hello = ready.extend({
  gradePreview: z.literal(true).optional(),
  version: z.literal(2), maxFrame: z.literal(maxFrame), methods: z.array(z.string().min(1))
})
const settings = z.strictObject({ stream: z.boolean().optional(), base: z.string(), model: z.string(), hasKey: z.boolean() })
const chunkSize = 512 * 1024

// Created by the backend while it owns the profile lock. Never follow a substituted directory link.
export async function transferDirectory(dataDir: string) {
  const directory = join(await realpath(dataDir), '.remna-transfer')
  const info = await lstat(directory)
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new TaskError('文件中转目录不可用', 'state')
  return directory
}

// Never forward the server's message, which may include private request data.
export class BackendRpcError extends Error {
  constructor(readonly code: number) {
    super('本地后端拒绝了请求')
  }
}

export async function startBackend(command: ReturnType<typeof agentCommand>, dataDir: string, timeoutMs = 120_000,
  storage?: NativeStorage) {
  if (!isAbsolute(dataDir)) throw new TaskError('需要绝对数据目录', 'state')
  const args = [...command.args, '--backend-v2', '--data-dir', dataDir]
  if (storage) args.push('--credentials-fd', '3')
  const rpc = openRpcTransport({ file: command.file, args }, code => new BackendRpcError(code), !!storage)

  try {
    const result = hello.safeParse(await rpc.request('initialize', { version: 2 }, timeoutMs))
    if (!result.success || !result.data.methods.includes('health') || !result.data.methods.includes('shutdown')) {
      throw new TaskError('本地后端版本或能力不兼容', 'state')
    }
    const { instanceId, methods } = result.data
    if (storage && !rpc.credentials) throw new TaskError('凭据通道不可用', 'state')
    const credentials = storage && rpc.credentials
      ? attachCredentials(rpc.credentials, dataDir, instanceId, storage) : undefined
    let closing: Promise<void> | undefined

    async function request(method: string, params: Record<string, unknown> = {}, timeout = 5000) {
      if (closing || rpc.stopped) throw new TaskError('本地后端已关闭', 'state')
      if (method === 'initialize' || method === 'shutdown' || !methods.includes(method)) {
        throw new TaskError('本地后端不支持此操作', 'state')
      }
      if ('instanceId' in params) throw new TaskError('请求不能指定后端实例', 'state')
      if ('key' in params) throw new TaskError('请求不能携带明文密钥', 'state')
      if (method === 'document.import' && Buffer.byteLength(JSON.stringify(params)) > maxFrame - 512) {
        throw new TaskError('大资料请通过文件导入')
      }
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

    async function upload(method: 'document.import' | 'draft.accept' | 'draft.check', data: Uint8Array, params: object) {
      if (!(data instanceof Uint8Array) || !data.byteLength || data.byteLength > 50_000_000) {
        throw new TaskError('文件为空或超出大小限制')
      }
      const token = randomUUID()
      if (closing || rpc.stopped) throw new TaskError('本地后端已关闭', 'state')
      const file = join(await transferDirectory(dataDir), token + '.upload')
      const handle = await open(file, 'wx', 0o600)
      try {
        try { await handle.writeFile(data) } finally { await handle.close() }
        return await request(method, { ...params, token }, 60_000)
      } finally { await rm(file, { force: true }) }
    }

    function importDocument(title: string, data: Uint8Array, format: 'txt' | 'md' | 'markdown' | 'pdf',
      expectedId?: string) {
      return upload('document.import', data, { title, format, expectedId })
    }

    function drafts(method: 'draft.accept' | 'draft.check', params: Record<string, unknown>) {
      const data = Buffer.from(JSON.stringify(params))
      return data.length > maxFrame - 512
        ? upload(method, data, {}) : request(method, params, 60_000)
    }

    const probes = new Map<string, string>()
    async function change(kind: Kind, update: Update, requestId?: string) {
      if (!credentials) throw new TaskError('凭据通道不可用', 'state')
      const probing = requestId !== undefined
      const params = credentials.prepare(kind, probing ? 'probe' : 'save', update)
      try {
        if (!probing) return await request('settings.save', params, 15_000)
        if (params.keyRef) probes.set(requestId, params.keyRef)
        return await request('settings.probe', { ...params, requestId }, 160_000)
      } finally {
        if (params.keyRef) credentials.revoke(params.keyRef)
        if (probing) probes.delete(requestId)
      }
    }

    async function cancel(requestId: string) {
      const ref = probes.get(requestId)
      if (ref) credentials?.revoke(ref)
      await request('operation.cancel', { requestId })
    }

    async function transcribe(audio: Uint8Array, requestId: string = randomUUID()) {
      const total = audio.byteLength
      if (total < 1 || total > 20_000_000) throw new TaskError('录音大小不符合要求')
      await request('speech.begin', { requestId, total }, 15_000)
      try {
        for (let offset = 0; offset < total; offset += chunkSize) {
          const data = Buffer.from(audio.subarray(offset, offset + chunkSize)).toString('base64')
          await request('speech.chunk', { requestId, index: offset / chunkSize, data })
        }
        return z.string().parse(await request('speech.transcribe', { requestId }, 70_000))
      } catch (error) {
        await cancel(requestId).catch(() => {})
        throw error
      }
    }
    const tasks = backendTasks(instanceId, request, result.data.gradePreview)
    rpc.observeTasks(tasks)
    return {
      instanceId, methods: Object.freeze(methods), request,
      runTask: tasks.runTask, cancelTask: tasks.cancelTask,
      settings: async (kind: Kind) => settings.parse(await request('settings.read', { kind }, 15_000)),
      configure: async (kind: Kind, update: Update) => settings.parse(await change(kind, update)),
      probe: async (update: Update, requestId: string = randomUUID()) =>
        probeResultSchema.parse(await change('text', update, requestId)),
      transcribe, cancel, importDocument,
      acceptDrafts: (params: Record<string, unknown>) => drafts('draft.accept', params),
      checkDrafts: (params: Record<string, unknown>) => drafts('draft.check', params),
      closed: rpc.closed, get stopped() { return rpc.stopped },
      health: () => request('health'),
      close: () => closing ??= rpc.close({ instanceId })
    }
  } catch (error) {
    rpc.stop()
    await rpc.close()
    throw error
  }
}
export type Backend = Awaited<ReturnType<typeof startBackend>>
