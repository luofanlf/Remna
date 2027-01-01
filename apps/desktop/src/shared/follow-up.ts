import { z } from 'zod'
import { interviewTarget } from './interview'

const documentId = z.string().regex(/^[a-f0-9]{64}$/)
const taskId = z.uuid()
const document = z.strictObject({ taskId, documentId })
const interview = z.strictObject({ taskId, ...interviewTarget, grantId: z.uuid() })
const command = {
  operationId: z.uuid(), expectedRevision: z.int().nonnegative(),
  action: z.literal('checkDuplicates').nullable()
}
const child = { childTaskId: z.uuid() }
export const followUpCommand = z.union([document.extend(command), interview.extend(command)])
export const followUpQuery = z.union([document.extend(child), interview.extend(child)])
export const followUpReceipt = z.strictObject({ revision: z.int().positive(), childTaskId: z.uuid().nullable() })

// Manual checks compare the visible document edits. Interview drafts must
// be saved first and are resolved by the backend from the selected batch.
export const duplicateCheck = z.union([
  z.strictObject({ documentId, cards: z.array(z.strictObject({
    id: z.uuid(), front: z.string().trim().min(1).max(4000), category: z.string().trim().min(1).max(60)
  })).min(1).max(40000) }),
  z.strictObject({ ...interviewTarget, batchId: z.uuid() })
])
export const duplicateResult = z.strictObject({
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'empty']),
  batchId: z.uuid().nullable(), checked: z.int().nonnegative(),
  matches: z.array(z.strictObject({ id: z.uuid(), duplicates: z.array(z.string().min(1)).min(1) }))
}).refine(({ status, checked, matches }) => status === 'completed'
  ? checked >= matches.length && new Set(matches.map(item => item.id)).size === matches.length
  : matches.length === 0)

export type FollowUpTarget = z.infer<typeof document> | z.infer<typeof interview>
export type FollowUpCommand = z.infer<typeof followUpCommand>
export type FollowUpQuery = z.infer<typeof followUpQuery>
export type FollowUpReceipt = z.infer<typeof followUpReceipt>
export type DuplicateCheck = z.infer<typeof duplicateCheck>
export type DuplicateResult = z.infer<typeof duplicateResult>
