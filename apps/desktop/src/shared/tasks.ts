import { z } from 'zod'
import type { Feedback, GradePreview } from './ai'
import { reference } from './library'
import { historyConsent, interviewTarget } from './interview'

const envelope = { version: z.literal(1), taskId: z.uuid() }
const authorizedInterview = z.strictObject({ ...interviewTarget, grantId: z.uuid() })
const interview = { ...envelope, method: z.literal('interview'), ...authorizedInterview.shape, expectedRevision: z.int().positive() }
export const taskSchema = z.union([
  z.strictObject({ ...interview, action: z.literal('next'), history: historyConsent.optional() }),
  z.strictObject({ ...interview, action: z.literal('review') }),
  z.strictObject({ ...interview, action: z.literal('cards'), reportId: z.uuid(),
    reportVersion: z.int().positive(), pointIds: z.array(z.string().min(1)).min(1) }),
  z.strictObject({
    ...envelope, method: z.literal('cards.generate'), documentId: z.string().regex(/^[a-f0-9]{64}$/),
    preferred: z.union([z.uuid(), z.literal('')]), instruction: z.string().max(500)
  }),
  z.strictObject({
    ...envelope, method: z.literal('answer.grade'), card: reference.strict(),
    response: z.string().trim().min(1).max(20000)
  })
])

const documentTarget = z.strictObject({ taskId: z.uuid(), documentId: z.string().regex(/^[a-f0-9]{64}$/) })
const steeringChange = {
  operationId: z.uuid(), expectedRevision: z.int().nonnegative(), instruction: z.string().refine(value => value.length <= 500).nullable()
}
export const steeringTarget = z.union([documentTarget, authorizedInterview])
export const steeringCommand = z.union([documentTarget.extend(steeringChange), authorizedInterview.extend(steeringChange)])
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
  | { type: 'progress'; method: 'cards.generate' | 'interview'; completed: number; total: number }
)
export type TaskResult = Identity & (
  | { type: 'completed'; method: 'cards.generate' | 'interview' }
  | { type: 'completed'; method: 'answer.grade'; feedback: Feedback }
  | { type: 'cancelled' }
  | { type: 'failed'; code: 'model' | 'state' | 'internal'; message: string }
)
