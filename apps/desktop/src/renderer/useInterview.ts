import { useEffect, useRef, useState } from 'react'
import type { HistoryConsent, Interview, InterviewCommand, InterviewQuery, InterviewRelease } from '../shared/interview'
import { refresh, useView } from './store'

type Local<T> = T extends unknown ? Omit<T, 'operationId' | 'sessionId' | 'interviewId' | 'expectedRevision'> : never
type Command = Local<InterviewCommand>
type Request = { action: 'next'; history?: HistoryConsent } | { action: 'review' } |
  { action: 'cards'; reportId: string; reportVersion: number; pointIds: string[] }
type Pending = Request['action'] | 'saving' | 'loading'

function failure(error: unknown) {
  return String(error).split('Error: ').pop() || '未完成操作，请刷新记录'
}

// Only local, explicit commands can lead to a model call. Reads after interruption
// reconcile with the stored session without ever repeating a write or a request.
export function useInterview(releaseWorkspace: () => Promise<void>) {
  const backend = useView(state => state.backend)
  const [session, setSession] = useState<Interview>()
  const [pending, setPending] = useState<Pending>()
  const [progress, setProgress] = useState<{ completed: number; total: number }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [recover, setRecover] = useState<InterviewQuery>()
  const [started, setStarted] = useState(false)
  const [cardsTaskId, setCardsTaskId] = useState<string>()
  const active = useRef<string | null>(null)
  const sequence = useRef(0)
  const locked = useRef(false)
  const current = useRef<InterviewQuery | undefined>(undefined)
  const grant = useRef<InterviewRelease | undefined>(undefined)

  async function release() {
    const target = grant.current
    if (target) {
      await window.remna.releaseInterview(target)
      if (target === grant.current) grant.current = undefined
    }
    await releaseWorkspace()
  }

  useEffect(() => {
    if (backend === 'ready') {
      if (current.current) void open(current.current)
    } else {
      setSession(old => old && { ...old, paused: old.phase !== 'ended', grantId: null,
        context: { sources: [], fingerprint: '', canSummarize: false } })
      setStarted(false)
      setCardsTaskId(undefined)
      setPending(undefined)
      locked.current = false
    }
    return () => {
      ++sequence.current
      if (grant.current) void window.remna.releaseInterview(grant.current).catch(() => {})
      grant.current = undefined
      if (active.current) void window.remna.cancelTask(active.current).catch(() => {})
      active.current = null
      locked.current = false
    }
  }, [backend])

  function reset() {
    setCardsTaskId(undefined)
    setError('')
    setNotice('')
    setProgress(undefined)
    setRecover(undefined)
  }

  async function perform(query: InterviewQuery, options: {
    command?: Command
    askNext?: boolean
    request?: Request
  } = {}) {
    if (locked.current || backend !== 'ready') return
    const { command, askNext, request } = options
    const { sessionId, interviewId } = query
    const token = ++sequence.current
    const valid = () => token === sequence.current
    locked.current = true
    current.current = query
    reset()
    setPending(command ? 'saving' : request?.action ?? 'loading')

    async function read(target: InterviewQuery = query) {
      const snapshot = await window.remna.interview(target)
      if (!valid()) return
      current.current = { ...target, ...(snapshot.batch && { batchId: snapshot.batch.id }) }
      setSession(snapshot)
      return snapshot
    }

    try {
      let snapshot = session
      if (command) {
        if (command.action === 'import' || command.action === 'resumeImport') {
          await releaseWorkspace()
          if (!valid()) return
        }
        const operation = { sessionId, expectedRevision: session?.revision ?? 0, operationId: crypto.randomUUID() }
        const receipt = await window.remna.interviewCommand(command.action === 'import' || command.action === 'create'
          ? { ...operation, ...command, expectedRevision: 0 }
          : { ...operation, interviewId, ...command })
        if (receipt.grantId) {
          const target = { sessionId, interviewId: command.action === 'again' ? command.newInterviewId : interviewId,
            grantId: receipt.grantId }
          if (!valid()) return void window.remna.releaseInterview(target).catch(() => {})
          grant.current = target
        }
        if (command.action === 'accept') await refresh().catch(() => {
          if (valid()) setError('已入库，请重新打开卡库以刷新列表')
        })
        if (!valid()) return
        if (['pause', 'end', 'delete'].includes(command.action)) await release()
        if (!valid()) return
        if (command.action === 'delete') {
          current.current = undefined
          setSession(undefined)
          setNotice('已删除整个会话，已入库的卡片仍然保留。')
          return true
        }
        // A new interview shares a session, but never carries over the old batch,
        // grant, history selection or draft/report view.
        if (command.action === 'again') current.current = { sessionId, interviewId: command.newInterviewId }
        snapshot = await read(current.current)
        if (!snapshot || snapshot.revision !== receipt.revision) return
        if (command.action === 'accept') setNotice('已入库 ' + command.items.length + ' 张，可在今日复习中查看。')
        if (command.action === 'edit') setNotice('修改已保存，重复提示已更新。')
        if (command.action === 'clearSummaries') setNotice('已清除本会话的摘要，原始问答、复盘和草稿均保留。')
      } else if (!request) {
        return !!await read()
      }
      const next = askNext && snapshot?.phase === 'next'
      if (!next && !request) return true
      // Wait for the user to choose the scope for this question only.
      if (next && snapshot?.context.sources.length) return true
      if (snapshot?.grantId) {
        const taskId = crypto.randomUUID()
        active.current = taskId
        const action = request ?? { action: 'next' } as const
        setPending(action.action)
        const result = await window.remna.runTask({
          ...action, method: 'interview', taskId, sessionId, interviewId: snapshot.interviewId, version: 1,
          expectedRevision: snapshot.revision, grantId: snapshot.grantId
        }, update => {
          if (!valid() || update.taskId !== active.current || update.method !== 'interview') return
          if (update.type === 'started') {
            setStarted(true)
            if (action.action === 'cards') setCardsTaskId(taskId)
          }
          if (update.type === 'progress') setProgress({ completed: update.completed, total: update.total })
        })
        if (!valid()) return
        await read({ sessionId, interviewId: snapshot.interviewId })
        if (!valid()) return
        if (result.type !== 'completed') setCardsTaskId(undefined)
        if (result.type === 'failed') setError(result.message)
        else if (result.type === 'cancelled') setNotice('已停止，请核对已保存的进度。')
        else return true
      } else {
        setError('授权已失效，请核对本机记录并重新选择项目。')
      }
    } catch (err) {
      if (!valid()) return
      setCardsTaskId(undefined)
      setError(command?.action === 'resume' && command.workspaceId
        ? '恢复失败，请重新选择原来的项目文件夹，并核对模型设置。'
        : failure(err))
      try {
        await read(current.current)
      } catch {
        if (valid()) setRecover(current.current)
      }
    } finally {
      if (valid()) {
        active.current = null
        setPending(undefined)
        setStarted(false)
        locked.current = false
      }
    }
  }

  function cancel() {
    const taskId = active.current
    if (taskId) void window.remna.cancelTask(taskId).catch(() => {
      if (active.current === taskId) setError('停止失败，请核对最新进度')
    })
  }

  async function pause() {
    if (!active.current) return command({ action: 'pause' })
    // While a tool or model is running its revision may already be ahead of
    // our snapshot. Revoke the exact project or import grant to cancel at once.
    const token = ++sequence.current
    setPending('saving')
    setCardsTaskId(undefined)
    setStarted(false)
    try {
      await release()
    } catch {
      cancel()
      if (token === sequence.current) setError('暂停未确认，请核对进度或关闭窗口。')
    } finally {
      if (token === sequence.current) {
        active.current = null
        locked.current = false
        if (current.current) await open(current.current)
      }
    }
  }

  async function leave(keepSelection = false) {
    if (locked.current) return
    const token = ++sequence.current
    locked.current = true
    try {
      if (!keepSelection || grant.current) await release()
    } catch {
      if (sequence.current === token) setError('解除关联失败，请关闭窗口后重试。')
      return
    } finally {
      if (sequence.current === token) locked.current = false
    }
    if (sequence.current !== token) return
    current.current = undefined
    setSession(undefined)
    reset()
    return true
  }

  function open(query: InterviewQuery) {
    return perform(query)
  }

  function command(value: Command, askNext = false) {
    const sessionId = session?.sessionId ?? crypto.randomUUID()
    const batchId = session?.batch?.id
    const interviewId = session?.interviewId ?? sessionId
    return perform({ sessionId, interviewId, ...(batchId && { batchId }) }, { command: value, askNext })
  }

  function run(request: Request) {
    if (session) return perform({ sessionId: session.sessionId, interviewId: session.interviewId }, { request })
  }

  return { session, pending, started, cardsTaskId, progress, error, notice, recover, open, command, run, cancel, leave, pause }
}
export type InterviewController = ReturnType<typeof useInterview>
