import { useEffect, useState } from 'react'
import type { SteeringState, SteeringTarget } from '../shared/tasks'

export function DirectionEditor({ completed, started, prepared, onEditing, ...target }:
  SteeringTarget & { completed: number; started?: boolean; prepared?: boolean; onEditing?: (editing: boolean) => void }) {
  const interview = 'sessionId' in target
  const identity = interview ? target.grantId : target.taskId
  const [state, setState] = useState<SteeringState>()
  const [edit, setEdit] = useState<string>()
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    onEditing?.(edit !== undefined)
    return () => onEditing?.(false)
  }, [edit !== undefined, onEditing])

  function apply(value: SteeringState) {
    setState(old => old && old.revision > value.revision ? old : value)
  }

  useEffect(() => {
    let current = true
    void window.remna.steering(target).then(snapshot => {
      if (current) apply(snapshot)
    }).catch(() => {
      if (current) setMessage('无法读取当前方向')
    })
    return () => { current = false }
  }, [identity, completed, started, prepared, retry])

  async function submit(instruction: string | null) {
    if (!state?.nextSection || sending) return
    setSending(true)
    setMessage('')
    try {
      const receipt = await window.remna.steer({
        ...target, operationId: crypto.randomUUID(), expectedRevision: state.revision, instruction
      })
      apply(receipt)
      setEdit(undefined)
    } catch {
      setMessage('调整未确认，请核对最新进度和要求。')
      setRetry(n => n + 1)
    } finally {
      setSending(false)
    }
  }

  if (!message && (!state || (!state.active && !state.nextSection))) return null
  const canAdjust = !!state?.nextSection && edit === undefined
  return <div className="grid gap-2">
    {state && <>
      {(state.active || canAdjust) && <div className="row">
        {state.active && <small className="wrap-anywhere">{interview ? '当前方向' : '当前要求'} · {state.active}</small>}
        {canAdjust && <button className="outline-btn shrink-0 ml-auto"
          disabled={sending} onClick={() => setEdit(state.pending ?? state.active)}>调整方向</button>}
      </div>}
      {state.nextSection !== null && <>
        {state.pending !== null && <div className="row">
          <small role="status" className="wrap-anywhere">从第 {state.nextSection} {interview ? '题' : '段'}起使用新要求 · {state.pending || '默认'}
            {interview && <span className="block">暂停或关闭会清除未生效的调整。</span>}</small>
          <button className="quiet shrink-0" disabled={sending} onClick={() => submit(null)}>撤回调整</button>
        </div>}
        {edit !== undefined && <>
          <label>后续出题要求<input maxLength={500} autoFocus placeholder="留空恢复默认要求" disabled={sending}
            value={edit} onChange={event => setEdit(event.target.value)} /></label>
          <footer>
            <button disabled={sending} onClick={() => setEdit(undefined)}>取消修改</button>
            <button className="primary" disabled={sending} onClick={() => submit(edit.trim())}>确认调整</button>
          </footer>
        </>}
      </>}
    </>}
    {message && <div className="row"><small role="alert">{message}</small>
      <button onClick={() => { setMessage(''); setRetry(n => n + 1) }}>刷新方向</button>
    </div>}
  </div>
}
