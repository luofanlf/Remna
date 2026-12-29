import { TaskError } from '../task-error'
import { z } from 'zod'
import { feedbackSchema, type Feedback } from '../../shared/ai'
import type { Section } from '../../shared/document'

const draft = z.object({
  front: z.string().trim().min(1).max(4000),
  back: z.string().trim().min(1).max(20000),
  category: z.string().trim().min(1).max(60),
  quote: z.string().trim().min(1).max(500)
})
const output = z.object({ cards: z.array(draft).max(20) })
export type Generated = z.infer<typeof draft>

export const generateInput = z.strictObject({
  version: z.literal(1), preferred: z.string().max(60), instruction: z.string().max(500),
  section: z.strictObject({ text: z.string().min(1).max(3800), location: z.string().max(100) })
})
export const gradeInput = z.strictObject({
  version: z.literal(1), front: z.string().min(1).max(4000), back: z.string().min(1).max(20000),
  response: z.string().trim().min(1).max(20000)
})

export interface Reply {
  content?: string | null
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
}
export type Complete = (payload: object, signal: AbortSignal) => Promise<Reply>

export interface ToolAccess {
  definitions: object[]
  execute: (name: string, args: string) => unknown
}

export interface PythonAgent {
  generate(input: z.infer<typeof generateInput>, complete: Complete, access: ToolAccess,
    signal: AbortSignal, taskId: string): Promise<unknown>
  grade(input: z.infer<typeof gradeInput>, complete: Complete, signal: AbortSignal, taskId: string): Promise<unknown>
}

export function validateCards(value: unknown, section: Section) {
  const parsed = output.safeParse({ cards: value })
  if (!parsed.success) throw new TaskError('制卡结果格式错误，请重试')
  if (parsed.data.cards.some(card => !section.text.includes(card.quote))) {
    throw new TaskError('有卡片引用了原文中不存在的内容，请重试')
  }
  return parsed.data.cards
}

export function validateFeedback(value: unknown): Feedback {
  const result = feedbackSchema.safeParse(value)
  if (!result.success) throw new TaskError('批改格式异常，请重试或直接查看背面自评')
  const parsed = result.data
  if (parsed.verdict === 'uncertain') parsed.suggestedRating = null
  if (parsed.verdict === 'incorrect') parsed.suggestedRating = 'again'
  if (parsed.verdict === 'correct') parsed.suggestedRating = 'good'
  return parsed
}
