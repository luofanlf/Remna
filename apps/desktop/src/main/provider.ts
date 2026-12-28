import { TaskError } from '../agent/error'
import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { Kind, Settings, Update } from '../shared/ai'

export const service = z.enum(['text', 'speech'])
const endpoint = z.object({
  base: z.string().max(2048),
  model: z.string().trim().min(1).max(150),
  key: z.string().trim().max(4096).optional()
})
type Stored = { base: string; model: string; encrypted?: string }

function path(kind: Kind) {
  return join(app.getPath('userData'), kind + '-model.json')
}

function read(kind: Kind): Stored {
  const file = path(kind)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { base: '', model: '' }
}

export function settings(kind: Kind): Settings {
  const { base, model, encrypted } = read(kind)
  return { base, model, hasKey: Boolean(encrypted) }
}

function address(value: string) {
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new TaskError('请使用 HTTPS 地址或本机 HTTP 地址，不带凭据、查询或片段')
  }
  return url.href.replace(/\/+$/, '')
}

function resolve(kind: Kind, update?: Update) {
  const current = read(kind)
  const parsed = endpoint.safeParse(update ?? current)
  if (!parsed.success) throw new TaskError('请检查服务地址、模型名称与密钥')
  const { base, model, key } = parsed.data
  const normalized = address(base)
  if (current.encrypted && normalized !== current.base && key === undefined)
    throw new TaskError('更换地址后请重新输入密钥，或清除原密钥')
  const secret = key ?? (current.encrypted
    ? safeStorage.decryptString(Buffer.from(current.encrypted, 'base64')) : '')
  return { base: normalized, model, secret }
}

export function save(kind: Kind, update: Update) {
  const { base, model, secret } = resolve(kind, update)
  if (secret && !safeStorage.isEncryptionAvailable()) throw new TaskError('系统钥匙串不可用')
  const encrypted = secret ? safeStorage.encryptString(secret).toString('base64') : undefined
  const file = path(kind)
  writeFileSync(file + '.tmp', JSON.stringify({ base, model, encrypted }), { mode: 0o600 })
  renameSync(file + '.tmp', file)
  return settings(kind)
}

async function request(url: string, secret: string, body: FormData | string, signal?: AbortSignal) {
  const headers = new Headers()
  if (secret) headers.set('Authorization', 'Bearer ' + secret)
  if (typeof body === 'string') headers.set('Content-Type', 'application/json')
  const timeout = AbortSignal.timeout(45_000)
  const response = await fetch(url, {
    body, method: 'POST', headers, redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  }).catch(() => { throw new TaskError(timeout.aborted ? '服务响应超时' : '无法连接模型服务') })
  if (!response.ok) throw new TaskError('模型服务返回 HTTP ' + response.status)
  return response.json().catch(() => { throw new TaskError('模型没有返回 JSON') })
}

const chatResponse = z.object({
  choices: z.array(z.object({ message: z.object({
    content: z.string().nullish(),
    tool_calls: z.array(z.object({
      id: z.string(), type: z.literal('function'),
      function: z.object({ name: z.string(), arguments: z.string() })
    })).optional()
  }) })).min(1)
})

export async function chat(payload: object, signal?: AbortSignal, update?: Update) {
  const { base, model, secret } = resolve('text', update)
  const result = await request(base + '/chat/completions', secret, JSON.stringify({ ...payload, model }), signal)
  const parsed = chatResponse.safeParse(result)
  if (!parsed.success) throw new TaskError('对话响应格式不兼容')
  return parsed.data.choices[0].message
}

export async function probe(update: Update) {
  const messages = [{ role: 'user', content: 'Reply with JSON {"ok":true}.' }]
  await chat({ messages }, undefined, update)
  const structured = await chat({ messages, response_format: { type: 'json_object' } }, undefined, update)
    .then(result => JSON.parse(result.content ?? '').ok === true).catch(() => false)
  const tools = [{ type: 'function', function: {
    name: 'ping', description: 'Connection check', parameters: { type: 'object', properties: {} }
  } }]
  const calls = await chat({
    messages: [{ role: 'user', content: 'Call ping.' }], tools, tool_choice: 'required'
  }, undefined, update).then(result => result.tool_calls?.[0]?.function.name === 'ping').catch(() => false)
  return ['对话可用', structured ? 'JSON 可用' : 'JSON 未验证', calls ? '工具可用' : '工具未验证'].join(' · ')
}

export async function transcribe(audio: Uint8Array) {
  const { base, model, secret } = resolve('speech')
  const body = new FormData()
  body.set('model', model)
  body.set('file', new Blob([new Uint8Array(audio)], { type: 'audio/webm' }), 'answer.webm')
  const data = await request(base + '/audio/transcriptions', secret, body)
  const result = z.object({ text: z.string().trim().min(1).max(20000) }).safeParse(data)
  if (!result.success) throw new TaskError('没有识别到文字')
  return result.data.text
}
