import { expect, test, vi } from 'vitest'
import samples from '../../../../tests/fixtures/agent-v1.json'
import { createAgentTasks } from './agent-tasks'
import { generateInput, gradeInput } from './sidecar/contract'

test('宿主拒绝越界输入、错误引文和无效反馈，独立复核建议', async () => {
  const { generate, grade } = samples
  const { section } = generate.input
  for (const extra of [{ version: 2 }, { library: {} }, { section: { ...section, path: '/file' } }]) {
    expect(generateInput.safeParse({ ...generate.input, ...extra }).success).toBe(false)
  }
  expect(() => generateInput.parse({ ...generate.input, section: {
    ...section, text: generate.oversize.value.repeat(generate.oversize.repeat)
  } })).toThrow()
  expect(() => gradeInput.parse({ ...grade.input,
    response: grade.oversize.value.repeat(grade.oversize.repeat) })).toThrow()

  const documentId = 'a'.repeat(64)
  const save = vi.fn()
  const tasks = createAgentTasks({
    content: () => grade.input, read: () => ({ cards: [], decks: [] }),
    documents: { get: () => ({ id: documentId, title: '笔记', sections: [section] }) },
    drafts: { batch: () => ({ completed: 0 }), save }
  }, vi.fn(), vi.fn(), {
    generate: async () => generate.invalid.cards,
    grade: vi.fn().mockResolvedValueOnce(grade.invalid).mockResolvedValue(grade.replies[1])
  })
  expect(await tasks.run({ version: 1, taskId: crypto.randomUUID(), method: 'cards.generate',
    documentId, preferred: '', instruction: '' })).toMatchObject({ type: 'failed', code: 'model' })
  expect(save).not.toHaveBeenCalled()
  const answer = () => tasks.run({ version: 1, taskId: crypto.randomUUID(), method: 'answer.grade',
    card: { id: crypto.randomUUID(), revision: 1 }, response: grade.input.response })
  expect(await answer()).toMatchObject({ type: 'failed', code: 'model' })
  expect(await answer()).toMatchObject({ type: 'completed', feedback: { suggestedRating: null } })
})
