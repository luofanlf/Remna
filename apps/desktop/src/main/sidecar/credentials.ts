import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { z } from 'zod'
import type { Kind, Update } from '../../shared/ai'
import { TaskError } from '../task-error'

export type NativeStorage = Pick<Electron.SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>
const frameLimit = 64 * 1024
const stored = z.strictObject({
  stream: z.boolean().optional(),
  base: z.string().max(2048), model: z.string().max(150), encrypted: z.string().min(1).optional()
})
const identity = {
  id: z.string().min(1).max(128), instanceId: z.string(), kind: z.enum(['text', 'speech'])
}
const command = z.union([
  z.strictObject({ ...identity, op: z.literal('read') }),
  z.strictObject({
    ...identity, op: z.enum(['save', 'resolve']), version: z.string().min(1),
    base: z.string().max(2048), model: z.string().min(1).max(150),
    stream: z.literal(false).optional(),
    purpose: z.enum(['save', 'probe', 'chat', 'transcribe']), keyRef: z.uuid().optional()
  })
])
const denied = () => new TaskError('凭据不可用，请检查服务设置', 'state')

function address(base: string) {
  if (!base || base.length > 2048 || /[\\?#]/.test(base)) throw denied()
  let url
  try { url = new URL(base) } catch { throw denied() }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw denied()
  }
  return url.href.replace(/\/+$/, '')
}

function read(file: string) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { base: '', model: '', encrypted: undefined }
    throw denied()
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > frameLimit) throw denied()
    return stored.parse(JSON.parse(readFileSync(fd, 'utf8')))
  } finally { closeSync(fd) }
}

function write(file: string, data: z.infer<typeof stored>) {
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, JSON.stringify(data)) } finally { closeSync(fd) }
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* no temporary file */ }
    throw error
  }
}

function metadata(value: z.infer<typeof stored>) {
  const version = createHash('sha256').update(JSON.stringify(value)).digest('hex')
  return { base: value.base, model: value.model, hasKey: Boolean(value.encrypted), version,
    ...(value.stream === false && { stream: false }) }
}

export function attachCredentials(pipe: Duplex, dataDir: string, instanceId: string, storage: NativeStorage) {
  const path = (kind: Kind) => join(dataDir, kind + '-model.json')
  const grants = new Map<string, {
    kind: Kind; purpose: 'save' | 'probe'; base: string; model: string; version: string; key: string
    expires: number; timer: NodeJS.Timeout
  }>()
  function revoke(ref: string) {
    clearTimeout(grants.get(ref)?.timer)
    grants.delete(ref)
  }

  function handle(value: unknown) {
    const message = command.parse(value)
    if (message.instanceId !== instanceId) throw denied()
    const { kind, op } = message
    const file = path(kind)
    const current = read(file)
    const info = metadata(current)
    if (op === 'read') return info
    const { base, model, version, purpose, keyRef } = message
    if (version !== info.version || address(base) !== base) throw denied()
    if ('stream' in message && (kind !== 'text' || op !== 'save')) throw denied()
    if ((op === 'save') !== (purpose === 'save')) throw denied()
    if (op === 'resolve' && (kind === 'speech') !== (purpose === 'transcribe')) throw denied()
    if (purpose === 'chat' || purpose === 'transcribe') {
      if (keyRef || base !== current.base || model !== current.model) throw denied()
    }
    let key: string | undefined
    if (keyRef) {
      const grant = grants.get(keyRef)
      revoke(keyRef)
      if (!grant || grant.expires <= Date.now() || grant.version !== version ||
          grant.base !== base || grant.kind !== kind || grant.model !== model || grant.purpose !== purpose) throw denied()
      key = grant.key
    } else if (current.encrypted && current.base !== base) throw denied()

    if (op === 'resolve') {
      if (key === undefined && current.encrypted) {
        key = storage.decryptString(Buffer.from(current.encrypted, 'base64'))
      }
      return { key: key ?? '' }
    }
    let encrypted = current.encrypted
    if (key !== undefined) {
      if (key && !storage.isEncryptionAvailable()) throw denied()
      encrypted = key ? storage.encryptString(key).toString('base64') : undefined
    }
    const next = { base, model, encrypted, ...(message.stream === false && { stream: false }) }
    write(file, next)
    return metadata(next)
  }

  // fd 3 is a separate private channel. Never include an exception or credential in an RPC error.
  let buffer = Buffer.alloc(0)
  pipe.on('data', (chunk: Buffer) => {
    try {
      buffer = Buffer.concat([buffer, chunk])
      let end
      while ((end = buffer.indexOf(10)) >= 0) {
        if (end >= frameLimit) throw denied()
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end)))
        buffer = buffer.subarray(end + 1)
        const id = identity.id.parse(data.id)
        let reply
        try { reply = { id, instanceId, result: handle(data) } }
        catch { reply = { id, instanceId, error: true } }
        const line = JSON.stringify(reply)
        if (Buffer.byteLength(line) >= frameLimit) throw denied()
        pipe.write(line + '\n')
      }
      if (buffer.length > frameLimit) throw denied()
    } catch { pipe.destroy() }
  })
  pipe.on('close', () => { for (const ref of grants.keys()) revoke(ref) })

  function prepare(kind: Kind, purpose: 'save' | 'probe', update: Update) {
    try {
      identity.kind.parse(kind)
      const base = address(update.base)
      const model = update.model.trim()
      const key = update.key?.trim()
      if (!model || model.length > 150 || /[\r\n]/.test(model)) throw denied()
      if (key && (key.length > 4096 || /[^\x20-\x7e]/.test(key))) throw denied()
      const params = { kind, base, model,
        ...(purpose === 'save' && kind === 'text' && update.stream === false && { stream: false }) }
      if (key === undefined) return { ...params, keyRef: undefined }
      const keyRef = randomUUID()
      const version = metadata(read(path(kind))).version
      const timer = setTimeout(() => revoke(keyRef), 15_000).unref()
      grants.set(keyRef, { kind, purpose, base, model, key, version, timer, expires: Date.now() + 15_000 })
      return { ...params, keyRef }
    } catch { throw denied() }
  }
  return { prepare, revoke }
}
