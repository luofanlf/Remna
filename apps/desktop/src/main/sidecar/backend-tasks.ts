import { z } from 'zod'
import { feedbackSchema, gradePreviewSchema } from '../../shared/ai'
import { taskSchema, type Task, type TaskResult, type TaskUpdate } from '../../shared/tasks'
import { TaskError } from '../task-error'

const ids = { instanceId: z.string().min(1), taskId: z.uuid() }
const accepted = z.strictObject({ ...ids, accepted: z.literal(true) })
const identity = { ...ids, seq: z.int().positive(), kind: z.enum(['answer.grade', 'cards.generate', 'interview']) }
const started = z.strictObject({ ...identity, type: z.literal('started') })
const progress = z.strictObject({
  ...identity, type: z.literal('progress'), kind: z.enum(['cards.generate', 'interview']),
  completed: z.int().nonnegative(), total: z.int().positive()
}).refine(value => value.completed <= value.total)
const cancelled = z.strictObject({ ...identity, type: z.literal('cancelled') })
const failed = z.strictObject({
  ...identity, type: z.literal('failed'), code: z.enum(['model', 'state', 'internal']),
  reason: z.enum(['invalid', 'network', 'timeout', 'http', 'budget']).optional(),
  httpStatus: z.int().min(100).max(599).optional()
})
const completed = z.strictObject({ ...identity, type: z.literal('completed') })
const preview = z.strictObject({
  ...ids, kind: z.literal('answer.grade'), type: z.literal('preview'),
  revision: z.int().positive(), preview: gradePreviewSchema
})
const notification = z.union([started, progress, preview, cancelled, failed, completed])
const status = z.union([started, progress, cancelled, failed,
  completed.extend({ kind: z.enum(['cards.generate', 'interview']) }),
  completed.extend({ kind: z.literal('answer.grade'), feedback: feedbackSchema.strict() })
])
type Event = z.infer<typeof notification>
type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>
const invalid = () => new TaskError('任务响应无效，请重试', 'state')
const messages = {
  state: '任务状态已变化，请重新打开后重试',
  model: '模型服务不可用，请检查设置或稍后重试',
  internal: '任务失败，请重新打开后重试'
}
function failure(state: z.infer<typeof failed>) {
  if (state.code === 'model') {
    if (state.reason === 'http' && state.httpStatus) return '模型服务返回 HTTP ' + state.httpStatus
    if (state.reason === 'budget') return '材料超出模型可用范围，请缩小选点或项目范围后重试'
    if (state.reason === 'invalid') return '模型响应格式异常，请重试'
    if (state.reason === 'network') return '无法连接模型服务'
    if (state.reason === 'timeout') return '服务响应超时'
  }
  return messages[state.code]
}

export function backendTasks(instanceId: string, request: Request, gradePreview = false) {
  const active = new Map<string, { receive: (event: Event) => void; reject: (error: Error) => void }>()

  async function runTask(raw: Task, onUpdate?: (update: TaskUpdate) => void): Promise<TaskResult> {
    const task = taskSchema.safeParse(raw)
    if (!task.success) throw new TaskError('任务参数或协议版本无效', 'state')
    const { method, version, ...params } = task.data
    const { taskId } = params
    const id = { taskId, version }
    if (active.has(taskId)) throw new TaskError('任务编号已在使用', 'state')
    return new Promise<TaskResult>((resolve, reject) => {
      let seq = 0
      let revision = 0
      const previews = gradePreview && method === 'answer.grade' && !!onUpdate
      function finish(result: TaskResult) {
        active.delete(taskId)
        resolve(result)
      }
      function fail(error: Error) {
        if (active.get(taskId)?.receive !== receive) return
        active.delete(taskId)
        reject(error)
      }

      // Even when ack and events share a single stdout chunk, validate the ack first.
      let queue = request('task.start', { ...params, kind: method, ...(previews && { preview: true }) }).then(value => {
        const ack = accepted.safeParse(value)
        if (!ack.success || ack.data.instanceId !== instanceId || ack.data.taskId !== taskId) throw invalid()
      }).catch(fail)

      async function advance(event: Event) {
        if (active.get(taskId)?.receive !== receive) return
        if (event.type === 'preview') {
          if (!previews || seq !== 1 || event.revision <= revision) return
          revision = event.revision
          return onUpdate?.({ ...id, method: event.kind, type: 'preview', preview: event.preview })
        }
        if (event.seq <= seq) return
        let state
        if (event.seq === seq + 1 && (event.type === 'started' || event.type === 'progress')) {
          state = event
        } else {
          // Only a status snapshot can deliver final feedback or recover a sequence gap.
          const snapshot = status.safeParse(await request('task.status', { taskId }))
          if (active.get(taskId)?.receive !== receive) return
          if (!snapshot.success) throw invalid()
          state = snapshot.data
          if (state.instanceId !== instanceId || state.taskId !== taskId || state.kind !== method ||
              state.seq < event.seq || (state.seq === event.seq && state.type !== event.type)) throw invalid()
        }
        seq = state.seq
        switch (state.type) {
          case 'started':
            return onUpdate?.({ ...id, method, type: 'started' })
          case 'progress':
            return onUpdate?.({ ...id, method: state.kind, type: 'progress',
              completed: state.completed, total: state.total })
          case 'cancelled':
            return finish({ ...id, type: 'cancelled' })
          case 'failed':
            return finish({ ...id, type: 'failed', code: state.code, message: failure(state) })
          case 'completed':
            return finish(state.kind === 'answer.grade'
              ? { ...id, type: 'completed', method: state.kind, feedback: state.feedback }
              : { ...id, type: 'completed', method: state.kind })
        }
      }
      function receive(event: Event) {
        if (event.kind !== method) return fail(invalid())
        queue = queue.then(() => advance(event)).catch(fail)
      }
      active.set(taskId, { receive, reject })
    })
  }

  async function cancelTask(taskId: string) {
    if (!z.uuid().safeParse(taskId).success) throw new TaskError('任务编号无效', 'state')
    if (await request('task.cancel', { taskId }) !== null) throw invalid()
  }

  return {
    runTask, cancelTask,
    event(value: unknown) {
      const event = notification.parse(value)
      if (event.instanceId === instanceId) active.get(event.taskId)?.receive(event)
    },
    disconnect(error: Error) {
      for (const task of active.values()) task.reject(error)
      active.clear()
    }
  }
}
