import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CircleAlert, CircleCheck, CircleX, Info, LoaderCircle, LockKeyhole } from 'lucide-react'
import { settingsReadErrors, type Kind, type ProbeResult, type Settings } from '../shared/ai'

type Feedback = 'testing' | 'saving' | 'deleting' | 'deleted' | ProbeResult | { error: string }

function Capability({ name, verified }: { name: string; verified: boolean }) {
  const Icon = verified ? CircleCheck : CircleAlert
  return <span className={verified ? 'probe-ok' : 'probe-unverified'}>
    <Icon size={18} aria-hidden="true" />{name}{verified ? '可用' : '未验证'}
  </span>
}

function SettingsFeedback({ state }: { state: Feedback }) {
  if (state === 'saving' || state === 'deleting') return null
  if (state === 'deleted') return <p className="probe-status probe-ok" role="status">
    <CircleCheck size={18} aria-hidden="true" />已从本机删除 API Key
  </p>
  if (state === 'testing') return <p className="probe-status quiet" role="status">
    <LoaderCircle size={18} aria-hidden="true" className="motion-safe:animate-spin" />正在测试连接…
  </p>
  if ('error' in state) return <p className="probe-status danger" role="status">
    <CircleX size={18} aria-hidden="true" />{state.error}
  </p>
  return <p className="probe-status probe-results" role="status">
    <Capability name="对话" verified={state.chat} />
    <i aria-hidden="true" />
    <Capability name="JSON " verified={state.json} />
    <i aria-hidden="true" />
    <Capability name="工具" verified={state.tools} />
  </p>
}

export function SettingsDialog({ initial, close }: { initial: Kind; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const confirmation = useRef<HTMLDialogElement>(null)
  const replaceButton = useRef<HTMLButtonElement>(null)
  const [kind, setKind] = useState<Kind>(initial)
  const [showScope, setShowScope] = useState(false)
  const [config, setConfig] = useState<Settings>()
  const [retry, setRetry] = useState(0)
  const [replacement, setReplacement] = useState<'empty' | 'ready'>()
  const [feedback, setFeedback] = useState<Feedback>()
  const writing = feedback === 'saving' || feedback === 'deleting'
  const busy = feedback === 'testing' || writing
  const canSubmit = config && !busy && replacement !== 'empty'
  const canRetryRead = !config && typeof feedback === 'object' && 'error' in feedback
    && feedback.error !== settingsReadErrors.disconnected
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let active = true
    window.remna.settings(kind).then(value => { if (active) setConfig(value) })
      .catch(error => {
        if (!active) return
        const message = String(error).split('Error: ').pop()
        setFeedback({ error: Object.values(settingsReadErrors).find(text => text === message) ?? settingsReadErrors.unavailable })
      })
    return () => { active = false }
  }, [kind, retry])

  async function deleteKey() {
    if (!config?.hasKey || busy) return
    // Delete against the saved endpoint only. Other edits stay in the form.
    const { base, model, stream } = config
    setFeedback('deleting')
    try {
      const current = await window.remna.settings(kind)
      if (!current.hasKey || current.base !== base || current.model !== model || current.stream !== stream) {
        setFeedback({ error: '模型设置已变化，请重新打开设置后再删除' })
        return
      }
      setConfig(await window.remna.configure(kind, { base, model, stream, key: '' }))
      setFeedback('deleted')
    } catch (error) {
      setFeedback({ error: String(error).split('Error: ').pop() || '未能删除 API Key' })
    } finally {
      confirmation.current?.close()
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit) return
    const form = new FormData(event.currentTarget)
    const key = String(form.get('key') ?? '').trim()
    if (replacement && !key) return
    const update = {
      base: String(form.get('base')).trim(),
      model: String(form.get('model')).trim(),
      ...(kind === 'text' && { stream: form.has('stream') }),
      key: key || undefined
    }
    const test = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test'
    setFeedback(test ? 'testing' : 'saving')
    try {
      if (test) setFeedback(await window.remna.probe(update))
      else {
        await window.remna.configure(kind, update)
        if (dialog.current?.open) close()
      }
    } catch (error) {
      setFeedback({ error: String(error).split('Error: ').pop() || '请检查设置' })
    }
  }

  return <dialog className="wide model-settings" ref={dialog} onCancel={event => writing ? event.preventDefault() : close()} aria-label="模型设置">
    <form onSubmit={submit} onChange={() => setFeedback(undefined)} key={kind}>
      <div className="row">
        <div className="row">
          <h2>模型设置</h2>
          <button type="button" className="quiet" aria-label="发送范围" title="发送范围" aria-expanded={showScope}
            onClick={() => setShowScope(value => !value)}><Info size={16} /></button>
        </div>
        <div className="model-tabs" role="group" aria-label="服务类型">
          {(['text', 'speech'] as const).map(value =>
            <button key={value} type="button" disabled={busy} aria-pressed={kind === value} onClick={() => {
              if (kind === value) return
              setConfig(undefined)
              setReplacement(undefined)
              setFeedback(undefined)
              setKind(value)
            }}>{value === 'text' ? '文本' : '语音'}</button>)}
        </div>
      </div>
      {showScope && <p>{kind === 'text' ? '批改时发送卡片正反面和你的回答。测试连接只发送测试消息。'
        : '转写时将录音发送至所填的 API 地址。'}</p>}
      {config && <fieldset className="contents" disabled={busy}>
        <label className="dialog-field">API 地址<input type="url" required name="base" placeholder="https://api.openai.com/v1" defaultValue={config.base} /></label>
        <label className="dialog-field">模型名称<input name="model" required defaultValue={config.model} /></label>
        {config.hasKey && !replacement ? <div className="dialog-field" role="group" aria-label="已保存的密钥">
          <span>API Key</span>
          <div className="key-actions">
            <LockKeyhole size={15} aria-hidden="true" />已加密保存
            <button ref={replaceButton} type="button" onClick={() => {
              setReplacement('empty')
              setFeedback(undefined)
            }}>更换</button>
            <button type="button" className="danger" onClick={() => confirmation.current?.showModal()}>删除</button>
          </div>
        </div> : <div className="dialog-field key-entry">
          <label htmlFor="model-key">API Key</label>
          {replacement && <button type="button" onClick={() => {
            setReplacement(undefined)
            setFeedback(undefined)
            requestAnimationFrame(() => replaceButton.current?.focus())
          }}>取消更换</button>}
          <input id="model-key" name="key" type="password" autoComplete="off" autoFocus={!!replacement || feedback === 'deleted'}
            required={!!replacement} placeholder={replacement ? '输入新密钥，保存后生效' : '本地服务可留空'}
            onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }}
            onChange={event => {
              if (replacement) setReplacement(event.currentTarget.value.trim() ? 'ready' : 'empty')
            }} />
        </div>}
        {kind === 'text' && <label className="row stream-option">
          <input type="checkbox" name="stream" defaultChecked={config.stream !== false} />
          流式输出
        </label>}
      </fieldset>}
      {!config && !feedback && <p className="probe-status quiet" role="status">正在读取模型设置…</p>}
      {feedback && <SettingsFeedback state={feedback} />}
      <footer>
        {canRetryRead && <button type="button" onClick={() => {
          setFeedback(undefined)
          setRetry(value => value + 1)
        }}>重新读取</button>}
        {kind === 'text' && <button className="outline-btn" disabled={!canSubmit} value="test">{feedback === 'testing' ? '连接中…' : '测试连接'}</button>}
        <button type="button" disabled={writing} onClick={close}>取消</button>
        <button className="primary" disabled={!canSubmit}>{feedback === 'saving' ? '保存中…' : '保存'}</button>
      </footer>
    </form>
    {config?.hasKey && !replacement && <dialog ref={confirmation} role="alertdialog" aria-labelledby="delete-key-title" aria-describedby="delete-key-details"
      onCancel={event => {
        event.stopPropagation()
        if (busy) event.preventDefault()
      }}>
      <div className="key-confirm">
        <h2 id="delete-key-title">删除{kind === 'text' ? '文本' : '语音'}模型的 API Key？</h2>
        <p id="delete-key-details">确认后立即从这台 Mac 上删除「{config.model}」的密钥。服务商处的密钥仍然有效。</p>
        <footer>
          <button type="button" disabled={busy} onClick={() => confirmation.current?.close()}>取消</button>
          <button type="button" disabled={busy} className="delete-key" onClick={deleteKey}>
            {feedback === 'deleting' ? '删除中…' : '确认删除'}
          </button>
        </footer>
      </div>
    </dialog>}
  </dialog>
}
