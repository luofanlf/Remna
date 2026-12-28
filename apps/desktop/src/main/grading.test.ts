import { expect, test, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/mock' }, safeStorage: {} }))
vi.mock('node:fs', () => ({
  existsSync: () => true,
  readFileSync: () => JSON.stringify({ base: 'http://localhost:8080/v1', model: 'test' })
}))

import { grade, parseFeedback } from '../agent/runtime'
import { chat } from './provider'

test('超时提供可恢复的提示', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    init.signal?.throwIfAborted()
    throw new Error('Unexpected request')
  })
  try {
    await expect(grade({ version: 1, front: '正面', back: '背面', response: '回答' }, chat, new AbortController().signal)).rejects.toThrow('超时')
  } finally {
    timeout.mockRestore()
    vi.unstubAllGlobals()
  }
})

test('证据不足时清除评级建议，缺字段时禁止入库', () => {
  const result = parseFeedback(JSON.stringify({
    verdict: 'uncertain', suggestedRating: 'good', covered: [], missing: [], errors: [], feedback: '请自评'
  }))
  expect(result.suggestedRating).toBeNull()
  expect(() => parseFeedback('{}')).toThrow('格式异常')
})
