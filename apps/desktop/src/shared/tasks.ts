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

export const steeringTarget = z.strictObject({ taskId: z.uuid(), documentId: z.string().regex(/^[a-f0-9]{64}$/) })
export const steeringCommand = steeringTarget.extend({
  operationId: z.uuid(), expectedRevision: z.int().nonnegative(), instruction: z.string().max(500).nullable()
})
export const steeringState = z.strictObject({
  revision: z.int().nonnegative(), active: z.string().max(500), pending: z.string().max(500).nullable(),
  nextSection: z.int().positive().nullable()
})
export type SteeringTarget = z.infer<typeof steeringTarget>
export type SteeringCommand = z.infer<typeof steeringCommand>
export type SteeringState = z.infer<typeof steeringState>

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
