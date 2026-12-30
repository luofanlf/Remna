import { z } from 'zod'
import type { Feedback, GradePreview } from './ai'
import { reference } from './library'

const envelope = { version: z.literal(1), taskId: z.uuid() }
export const taskSchema = z.discriminatedUnion('method', [
  z.strictObject({
    ...envelope, method: z.literal('cards.generate'), documentId: z.string().regex(/^[a-f0-9]{64}$/),
    preferred: z.union([z.uuid(), z.literal('')]), instruction: z.string().max(500)
  }),
  z.strictObject({
    ...envelope, method: z.literal('answer.grade'), card: reference.strict(),
    response: z.string().trim().min(1).max(20000)
  })
])

export type Task = z.infer<typeof taskSchema>
type Identity = Pick<Task, 'version' | 'taskId'>
export type TaskUpdate = Identity & (
  | { type: 'started'; method: Task['method'] }
  | { type: 'preview'; method: 'answer.grade'; preview: GradePreview }
  | { type: 'progress'; method: 'cards.generate'; completed: number; total: number }
)
export type TaskResult = Identity & (
  | { type: 'completed'; method: 'cards.generate' }
  | { type: 'completed'; method: 'answer.grade'; feedback: Feedback }
  | { type: 'cancelled' }
  | { type: 'failed'; code: 'model' | 'state' | 'internal'; message: string }
)
