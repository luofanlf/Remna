import { z } from 'zod'

export type Kind = 'text' | 'speech'
export const settingsReadErrors = {
  file: '模型设置读取失败，请检查配置文件格式和访问权限',
  timeout: '读取模型设置超时，请稍后重试',
  disconnected: '模型设置通道已断开。请先保留当前输入，按 ⌘Q 退出后重新打开 Remna。',
  unavailable: '暂时无法读取模型设置，请稍后重试'
} as const

interface Endpoint {
  stream?: boolean
  base: string
  model: string
}
export interface Settings extends Endpoint {
  hasKey: boolean
}
export interface Update extends Endpoint {
  key?: string
}
export const probeResultSchema = z.strictObject({
  chat: z.literal(true),
  json: z.boolean(),
  tools: z.boolean()
})
export type ProbeResult = z.infer<typeof probeResultSchema>

const items = z.array(z.string().max(1000)).max(30)
export const feedbackSchema = z.object({
  verdict: z.enum(['correct', 'partial', 'incorrect', 'uncertain']),
  covered: items,
  missing: items,
  errors: items,
  feedback: z.string().trim().min(1).max(3000),
  suggestedRating: z.enum(['again', 'good']).nullable()
})
export type Feedback = z.infer<typeof feedbackSchema>
export const gradePreviewSchema = z.strictObject({
  feedback: z.string().max(3000), covered: items, missing: items, errors: items
})
export type GradePreview = z.infer<typeof gradePreviewSchema>

export interface Grading {
  response: string
  feedback: Feedback
}
