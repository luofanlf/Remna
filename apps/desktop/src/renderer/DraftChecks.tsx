import { useEffect, useRef, useState } from 'react'
import type { DuplicateCheck, DuplicateResult, FollowUpReceipt, FollowUpTarget } from '../shared/follow-up'

interface Props {
  target?: FollowUpTarget
  running: boolean
  cards: { id: string; front: string }[]
  batchId?: string
  recheck?: () => DuplicateCheck
  onChecked?: (matches: Set<string>, manual: boolean) => void
  editedDuringRun?: boolean
}

// Key this component by generation, then by the reviewed batch or edits.
// A late receipt may cancel its own child but cannot affect a new view.
export function DraftChecks({ target, running, cards, batchId, recheck, onChecked, editedDuringRun }: Props) {
  const [receipt, setReceipt] = useState<FollowUpReceipt>({ revision: 0, childTaskId: null })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [result, setResult] = useState<DuplicateResult>()
  const controls = useRef<HTMLDivElement>(null)
  const child = useRef<string | null>(null)
  const live = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      if (child.current) void window.remna.cancelTask(child.current).catch(() => {})
    }
  }, [])
  useEffect(() => {
    if (running && target) controls.current?.scrollIntoView({ block: 'nearest' })
  }, [running, target?.taskId])

  async function schedule() {
    if (!target || busy) return
    setBusy(true)
    setMessage('')
    try {
      const value = await window.remna.followUp({ ...target, expectedRevision: receipt.revision,
        operationId: crypto.randomUUID(), action: receipt.childTaskId ? null : 'checkDuplicates' })
      if (!live.current) {
        if (value.childTaskId) await window.remna.cancelTask(value.childTaskId)
        return
      }
      child.current = value.childTaskId
      setReceipt(value)
    } catch {
      setMessage('未确认预约变更，可在审核时重新查重。')
    } finally { setBusy(false) }
  }

  function display(value: DuplicateResult, manual: boolean) {
    setResult(undefined)
    if (value.status === 'cancelled') return setMessage('查重已取消。')
    if (value.status === 'empty') return setMessage('无草稿可检查')
    if (value.status !== 'completed') return setMessage('查重未完成，可重新查重。')
    const ids = new Set(cards.map(item => item.id))
    if ((!manual && editedDuringRun) || value.batchId !== (batchId ?? null) ||
        value.checked > ids.size || value.matches.some(item => !ids.has(item.id))) {
      return setMessage('草稿已变化，请重新查重。')
    }
    onChecked?.(new Set(value.matches.map(item => item.id)), manual)
    setResult(value)
    setMessage('')
  }

  // Only observe a registered child after the parent has finished and the
  // freshly committed drafts are on screen. Never schedule on mount/retry.
  useEffect(() => {
    const { childTaskId } = receipt
    if (running || busy || !target || !childTaskId) return
    const query = { ...target, childTaskId }
    let timer: number | undefined
    let current = true
    async function poll() {
      try {
        const value = await window.remna.followUpStatus(query)
        if (!current || child.current !== childTaskId) return
        if (value.status === 'queued' || value.status === 'running') {
          timer = window.setTimeout(poll, 200)
          return
        }
        child.current = null
        setReceipt({ ...receipt, childTaskId: null })
        display(value, false)
      } catch {
        if (current && child.current === query.childTaskId) stop('查重未完成，可重新查重。')
      }
    }
    void poll()
    return () => { current = false; window.clearTimeout(timer) }
  }, [running, busy, receipt])

  function stop(notice: string) {
    const id = child.current
    child.current = null
    setReceipt({ ...receipt, childTaskId: null })
    setMessage(notice)
    if (id) void window.remna.cancelTask(id).catch(() => setMessage('取消未确认，已停止显示查重结果。'))
  }

  async function check() {
    if (!recheck || busy) return
    setBusy(true)
    setMessage('')
    setResult(undefined)
    try {
      const value = await window.remna.checkDrafts(recheck())
      if (live.current) display(value, true)
    } catch {
      setMessage('查重未完成，请核对草稿分类和正面后重试。')
    } finally { setBusy(false) }
  }

  if (running) return target && <div className="grid gap-1 scroll-mt-16" ref={controls}>
    <div className="row setup-note">
      <small role="status">{receipt.childTaskId ? '已排队 · ' : ''}
        成功后在本机检查本批新增草稿，并与{'interviewId' in target ? '同场草稿、' : ''}已有卡比对。</small>
      <button disabled={busy} onClick={schedule}>{receipt.childTaskId ? '撤销预约' : '完成后检查重复题'}</button>
    </div>
    {message && <small role="alert">{message}</small>}
  </div>
  if (receipt.childTaskId) return <div className="row setup-note">
    <small role="status">正在本机查重…</small>
    <button onClick={() => stop('查重已取消。')}>取消查重</button>
  </div>
  if (!result && !message && !recheck) return null
  const fronts = result?.matches.length ? new Map(cards.map(item => [item.id, item.front])) : null
  return <div className="grid gap-1">
    <div className="row setup-note">
      <small role="status">{result ? '已检查 ' + result.checked + ' 张 · 疑似重复 ' + result.matches.length + ' 张'
        : message || (busy ? '正在本机查重…' : '在本机检查当前待审草稿的正面。')}</small>
      {recheck && <button onClick={check} disabled={busy}>重新查重</button>}
    </div>
    {fronts && <ul className="grid gap-1 max-h-32 overflow-auto">
      {result?.matches.map(item => <li className="text-sm wrap-anywhere" key={item.id}>
        {fronts.get(item.id)} <small>· 与「{item.duplicates.join('」「')}」重复</small>
      </li>)}
    </ul>}
  </div>
}
