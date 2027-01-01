import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CircleAlert, CircleCheck, CircleX, LoaderCircle } from 'lucide-react'
import { settingsReadErrors, type Kind, type ProbeResult, type Settings } from '../shared/ai'

type Feedback = 'testing' | 'saving' | ProbeResult | { error: string }

function Capability({ name, verified }: { name: string; verified: boolean }) {
  const Icon = verified ? CircleCheck : CircleAlert
  return <span className={verified ? 'probe-ok' : 'probe-unverified'}>
    <Icon size={18} aria-hidden="true" />{name}{verified ? '可用' : '未验证'}
  </span>
}

function SettingsFeedback({ state }: { state: Feedback }) {
  if (state === 'saving') return null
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
  const [kind, setKind] = useState<Kind>(initial)
  const [config, setConfig] = useState<Settings>()
  const [retry, setRetry] = useState(0)
  const [feedback, setFeedback] = useState<Feedback>()
  const busy = feedback === 'testing' || feedback === 'saving'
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

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!config || busy) return
    const form = new FormData(event.currentTarget)
    const key = String(form.get('key') ?? '').trim()
    const update = {
      base: String(form.get('base')).trim(),
      model: String(form.get('model')).trim(),
      ...(kind === 'text' && { stream: form.has('stream') }),
      key: form.has('clear') ? '' : key || undefined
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

  return <dialog ref={dialog} onCancel={close} aria-label="模型设置">
    <form onSubmit={submit} onChange={() => setFeedback(undefined)} key={kind}>
      <div className="row"><h2>模型设置</h2>
        <div className="switch">
          {(['text', 'speech'] as const).map(value =>
            <button key={value} type="button" disabled={busy} aria-pressed={kind === value} onClick={() => {
              if (kind === value) return
              setConfig(undefined)
              setFeedback(undefined)
              setKind(value)
            }}>{value === 'text' ? '文本' : '语音'}</button>)}
        </div>
      </div>
      {config && <fieldset className="contents" disabled={busy}>
        <label>API 地址<input type="url" required name="base" placeholder="https://api.openai.com/v1" defaultValue={config.base} /></label>
        <label>模型名称<input name="model" required defaultValue={config.model} /></label>
        <label>API Key<input name="key" type="password" autoComplete="off"
          placeholder={config.hasKey ? '已加密保存，留空沿用' : '本地服务可留空'} /></label>
        {kind === 'text' && <label className="row justify-start">
          <input type="checkbox" name="stream" defaultChecked={config.stream !== false} />
          流式输出<small>服务不支持时可关闭</small>
        </label>}
        {config.hasKey && <label className="row justify-start"><input className="size-4" type="checkbox" name="clear" />清除原密钥</label>}
        <small>{kind === 'text' ? '提交批改会发送卡片正反面和你的回答。测试连接只发送测试消息。' :
          '结束录音后，将音频发送至此地址转写。'}</small>
      </fieldset>}
      {!config && !feedback && <p className="probe-status quiet" role="status">正在读取模型设置…</p>}
      {feedback && <SettingsFeedback state={feedback} />}
      <footer>
        {canRetryRead && <button type="button" onClick={() => {
          setFeedback(undefined)
          setRetry(value => value + 1)
        }}>重新读取</button>}
        {kind === 'text' && <button disabled={!config || busy} value="test">{feedback === 'testing' ? '连接中…' : '测试连接'}</button>}
        <button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={!config || busy}>{feedback === 'saving' ? '保存中…' : '保存'}</button>
      </footer>
    </form>
  </dialog>
}
