// Only pass constant, user-facing descriptions here. Provider bodies and arguments stay private.
export class TaskError extends Error {
  constructor(message: string, readonly code: 'model' | 'state' = 'model') {
    super(message)
  }
}
