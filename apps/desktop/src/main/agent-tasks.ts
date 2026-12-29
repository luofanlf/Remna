import { TaskError } from '../agent/error'
import { typescriptRuntime } from '../agent/runtime'
import { generateInput, gradeInput, validateCards, validateFeedback,
  type AgentRuntime, type Complete, type Generated } from '../agent/contract'
import { taskSchema, type Task, type TaskResult, type TaskUpdate } from '../shared/tasks'
import type { Library, Reference } from '../shared/library'
import type { Source } from '../shared/document'
import { sectionTools } from './agent-tools'

// The host can save drafts, but cannot accept them or change review state.
interface Host {
  read(): Library
  content(card: Reference): { front: string; back: string }
  documents: { get(id: string): Source }
  drafts: {
    batch(id: string): { completed: number }
    save(id: string, section: number, cards: Generated[]): void
  }
}

export function createAgentTasks(host: Host, complete: Complete, notify: (update: TaskUpdate) => void,
  runtime: AgentRuntime = typescriptRuntime) {
  const active = new Map<Task['method'], { taskId: string; controller: AbortController }>()

  function current(card: Reference) {
    try {
      return host.content(card)
    } catch {
      throw new TaskError('无法读取当前版本，请重新打开卡片', 'state')
    }
  }

  async function run(raw: unknown): Promise<TaskResult> {
    const parsed = taskSchema.safeParse(raw)
    if (!parsed.success) throw new Error('任务参数或协议版本无效')
    const task = parsed.data
    const { taskId, method, version } = task
    const identity = { version, taskId }
    if ([...active.values()].some(job => job.taskId === taskId)) {
      throw new Error('任务编号已在使用')
    }
    active.get(method)?.controller.abort()
    const controller = new AbortController()
    const { signal } = controller
    active.set(method, { taskId, controller })
    try {
      notify({ ...identity, type: 'started', method })
      if (task.method === 'answer.grade') {
        const { front, back } = current(task.card)
        const input = gradeInput.parse({ version, front, back, response: task.response })
        const result = await runtime.grade(input, complete, signal, taskId)
        signal.throwIfAborted()
        current(task.card)
        return { ...identity, type: 'completed', method: task.method, feedback: validateFeedback(result) }
      }

      const { documentId, preferred, instruction } = task
      const { sections } = host.documents.get(documentId)
      const start = host.drafts.batch(documentId).completed
      const library = host.read()
      const deck = library.decks.find(item => item.id === preferred)
      if (preferred && !deck) throw new TaskError('目标分类不存在', 'state')
      for (let index = start; index < sections.length; index++) {
        signal.throwIfAborted()
        const section = sections[index]
        const input = generateInput.parse({ version, section, instruction, preferred: deck?.name ?? '' })
        const result = await runtime.generate(input, complete, sectionTools(section, library), signal, taskId)
        signal.throwIfAborted()
        host.drafts.save(documentId, index, validateCards(result, section).map(card => ({
          ...card, category: deck?.name ?? card.category
        })))
        notify({ ...identity, type: 'progress', method: task.method, completed: index + 1, total: sections.length })
      }
      return { ...identity, type: 'completed', method: task.method }
    } catch (error) {
      if (signal.aborted) return { ...identity, type: 'cancelled' }
      if (error instanceof TaskError) return { ...identity, type: 'failed', code: error.code, message: error.message }
      return { ...identity, type: 'failed', code: 'internal', message: '任务失败，请检查设置或重新打开后重试' }
    } finally {
      if (active.get(method)?.controller === controller) active.delete(method)
    }
  }

  return {
    run,
    busy: () => active.size > 0,
    cancel(taskId: string) {
      for (const job of active.values()) if (job.taskId === taskId) job.controller.abort()
    },
    cancelAll() {
      for (const job of active.values()) job.controller.abort()
    }
  }
}
