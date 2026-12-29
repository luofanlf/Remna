import { expect, test } from 'vitest'
import samples from '../../../../../tests/fixtures/agent-v1.json'
import { gradeInput, validateFeedback } from '../../agent/contract'
import { typescriptRuntime } from '../../agent/runtime'
import { createRuntime } from './runtime'
import { agentCommand } from './transport'

const command = agentCommand(false, process.cwd())
test('使用相同模型回复，Python 批改只请求一次当前卡片，与本地反馈一致', async () => {
  const agent = createRuntime('python-grade', command)
  try {
    const input = gradeInput.parse(samples.grade.input)
    for (const response of samples.grade.replies) {
      const requests: object[] = []
      const complete = async (payload: object) => {
        requests.push(payload)
        return { content: JSON.stringify(response) }
      }
      const signal = new AbortController().signal
      const expected = await typescriptRuntime.grade(input, complete, signal)
      const result = await agent.runtime.grade(input, complete, signal, crypto.randomUUID())
      expect(validateFeedback(result)).toEqual(expected)
      expect(requests).toEqual([requests[0], requests[0]])
    }
  } finally {
    await agent.close()
  }
})
