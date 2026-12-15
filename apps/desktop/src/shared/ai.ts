import { z } from 'zod'

export type Kind = 'text' | 'speech'
export interface Endpoint {
  base: string
  model: string
}
export interface Settings extends Endpoint {
  hasKey: boolean
}
export interface Update extends Endpoint {
  key?: string
}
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

export interface Grading {
  response: string
  feedback: Feedback
}
