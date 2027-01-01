import { z } from 'zod'

// The renderer can address a stored session, never supply a path, tool or prompt.
// Match the Python and DOM limits in UTF-16 code units, including non-BMP text.
const nonEmpty = (limit: number) => z.string().refine(value => !!value.trim() && value.length <= limit)
export const interviewTarget = { sessionId: z.uuid(), interviewId: z.uuid() }
const counter = z.int().nonnegative()
const revision = z.int().positive()
const ids = z.array(z.string().min(1))
const card = { id: z.uuid(), revision }
const editable = {
  ...card, front: nonEmpty(4000), back: nonEmpty(20000), deckId: z.uuid()
}
const service = { base: z.string().min(1).max(2048), model: z.string().min(1).max(150) }
const consent = { ...service, workspaceId: z.uuid().optional() }
const project = { projectId: z.uuid(), projectRevision: revision }
const projectVersion = { id: z.uuid(), expectedRevision: revision }
const sources = { workspaceName: z.string().min(1).nullable(), sourceDeckId: z.uuid().nullable() }
export const interviewProject = z.strictObject({
  id: z.uuid(), name: z.string().min(1), revision, ...sources, sessionCount: counter
})
export const saveInterviewProject = z.strictObject({
  name: nonEmpty(80).transform(value => value.trim()), sourceDeckId: sources.sourceDeckId,
  // Omit to keep the binding, null to unlink, or supply a native-picker handle.
  workspaceId: z.uuid().nullable().optional(),
  id: projectVersion.id.optional(), expectedRevision: projectVersion.expectedRevision.optional()
}).refine(value => (value.id === undefined) === (value.expectedRevision === undefined))
export const deleteInterviewProject = z.strictObject(projectVersion)
const start = { sessionId: z.uuid(), operationId: z.uuid(), expectedRevision: counter }
const operation = { ...start, interviewId: z.uuid() }
const destination = z.union([z.uuid(), z.literal('')])
const topic = { topic: nonEmpty(500), deckId: destination }
const pair = z.strictObject({
  question: nonEmpty(800), answer: nonEmpty(4000), reference: nonEmpty(2000).optional()
})
export const interviewRelease = z.strictObject({ ...interviewTarget, grantId: z.uuid() })
export const interviewCommand = z.discriminatedUnion('action', [
  z.strictObject({ ...start, action: z.literal('create'), ...project, ...consent, ...topic, expectedRevision: z.literal(0) }),
  z.strictObject({ ...start, action: z.literal('import'), ...project, ...service, ...topic, expectedRevision: z.literal(0),
    pairs: z.array(pair).min(1).max(10) }),
  z.strictObject({ ...operation, action: z.literal('resumeImport'), ...service }),
  z.strictObject({ ...operation, action: z.literal('again'), grantId: z.uuid(), newInterviewId: z.uuid(), ...topic }),
  z.strictObject({ ...operation, action: z.literal('resume'), ...consent, sourceDeckId: sources.sourceDeckId }),
  z.strictObject({ ...operation, action: z.literal('answer'), turnId: z.string().min(1),
    text: nonEmpty(4000), finish: z.boolean() }),
  z.strictObject({ ...operation, action: z.literal('skip'), turnId: z.string().min(1) }),
  z.strictObject({ ...operation, action: z.enum(['stop', 'pause', 'end', 'delete', 'clearSummaries']) }),
  z.strictObject({ ...operation, action: z.literal('edit'), ...editable }),
  z.strictObject({ ...operation, action: z.literal('reject'), ...card }),
  z.strictObject({ ...operation, action: z.literal('accept'), batchId: z.uuid(),
    items: z.array(z.strictObject({ ...editable, duplicateKey: z.string(), allowDuplicate: z.boolean() })).min(1).max(10) })
])
export const interviewList = z.strictObject({ offset: counter.optional(), limit: revision.max(20).optional() })
export const interviewGet = z.strictObject({ ...interviewTarget, batchId: z.uuid().optional(), reportId: z.uuid().optional() })
export const evidenceRequest = z.strictObject({ ...interviewTarget, evidenceId: z.string().min(1) })
export const interviewReceipt = z.strictObject({ revision: counter, grantId: z.uuid().optional() })

const turn = z.strictObject({
  turnId: z.string(), question: z.string(), focus: z.string(), parentTurnId: z.string().nullable(),
  reference: z.string().optional(),
  answer: z.string().nullable(), skipped: z.boolean(), direction: z.string(), evidenceIds: ids
})
const evaluation = z.strictObject({
  turnId: z.string(), verdict: z.enum(['correct', 'partial', 'incorrect', 'unverified']),
  reason: z.string(), referenceAnswer: z.string(), evidenceIds: ids
})
const report = z.strictObject({
  reportId: z.uuid(), version: revision, coveredTurnIds: ids, summary: z.string(), items: z.array(evaluation),
  points: z.array(z.strictObject({ pointId: z.string(), title: z.string(), turnIds: ids, reason: z.string() }))
})
const draft = z.strictObject({
  ...editable, deckId: destination, reason: z.string(), pointIds: ids, turnIds: ids,
  status: z.enum(['pending', 'rejected', 'accepted']), duplicates: z.array(z.string()), duplicateKey: z.string()
})
const batch = z.strictObject({ id: z.uuid(), pointIds: ids, emptyReason: z.string(), drafts: z.array(draft) })
const version = z.strictObject({ id: z.uuid(), version: revision })
export const interviewSummary = z.strictObject({
  ...sources, projectId: project.projectId,
  ...interviewTarget, number: revision, topic: z.string(), project: z.string(), createdAt: counter, imported: z.boolean(),
  phase: z.enum(['next', 'answer', 'review', 'reported', 'ended']), paused: z.boolean()
})
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/)
export const historyConsent = z.strictObject({ fingerprint, summarize: z.boolean() })
const context = z.strictObject({
  sources: z.array(z.strictObject({ interviewId: z.uuid(), number: revision, version: revision, focus: z.array(z.string()) })),
  fingerprint: z.union([fingerprint, z.literal('')]), canSummarize: z.boolean()
})
export const interviewSnapshot = interviewSummary.extend({
  sessionInfo: z.strictObject({ count: revision, pending: counter, asking: z.boolean(), summaries: counter }),
  context,
  deckId: destination, revision, grantId: z.uuid().nullable(), service: z.string(), remaining: counter,
  reason: z.string(), unusedDirection: z.boolean(), truncated: z.boolean(), contextStart: counter.nullable(),
  turns: z.array(turn), report: report.nullable(), partial: report.nullable(),
  batch: batch.nullable(), batchReport: report.nullable(),
  batches: z.array(version.extend({ pending: counter })), reports: z.array(version)
})
const object = z.record(z.string(), z.unknown())
export const interviewEvidence = z.strictObject({
  tool: z.string(), arguments: object, result: object, createdAt: counter
})
export const interviewCitation = z.strictObject({
  ...interviewTarget, topic: z.string(), version: revision, stale: z.boolean(), imported: z.boolean(),
  turns: z.array(turn), items: z.array(evaluation)
}).nullable()

export type InterviewProject = z.infer<typeof interviewProject>
export type SaveInterviewProject = z.infer<typeof saveInterviewProject>
export type DeleteInterviewProject = z.infer<typeof deleteInterviewProject>
export type InterviewQuery = z.infer<typeof interviewGet>
export type InterviewRelease = z.infer<typeof interviewRelease>
export type InterviewReceipt = z.infer<typeof interviewReceipt>
export type ImportedPair = z.infer<typeof pair>
export type EvidenceRequest = z.infer<typeof evidenceRequest>
export type HistoryConsent = z.infer<typeof historyConsent>
export type Interview = z.infer<typeof interviewSnapshot>
export type InterviewSummary = z.infer<typeof interviewSummary>
export type InterviewCommand = z.infer<typeof interviewCommand>
export type Evidence = z.infer<typeof interviewEvidence>
export type InterviewSource = z.infer<typeof interviewCitation>
export type Report = z.infer<typeof report>
export type Turn = z.infer<typeof turn>
export type ProjectDraft = z.infer<typeof draft>
