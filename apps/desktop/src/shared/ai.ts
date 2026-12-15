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
export interface Feedback {
  verdict: 'correct' | 'partial' | 'incorrect' | 'uncertain'
  feedback: string
  covered: string[]
  missing: string[]
  errors: string[]
  suggestedRating: 'again' | 'good' | null
}
export interface Grading {
  response: string
  feedback: Feedback
}
