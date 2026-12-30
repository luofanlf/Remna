import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Kind, Settings } from '../shared/ai'

export function SettingsDialog({ initial, close }: { initial: Kind; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [kind, setKind] = useState<Kind>(initial)
  const [config, setConfig] = useState<Settings>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let active = true
    window.remna.settings(kind).then(value => { if (active) setConfig(value) })
      .catch(() => setMessage('无法读取设置'))
    return () => { active = false }
  }, [kind])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    const key = String(form.get('key') ?? '').trim()
    const update = {
      base: String(form.get('base')).trim(),
      model: String(form.get('model')).trim(),
      ...(kind === 'text' && { stream: form.has('stream') }),
      key: form.has('clear') ? '' : key || undefined
    }
    const test = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test'
    setBusy(true)
    setMessage('')
    try {
      if (test) setMessage(await window.remna.probe(update))
      else {
        await window.remna.configure(kind, update)
        close()
      }
    } catch (error) {
      setMessage(String(error).split('Error: ').pop() ?? '请检查设置')
    } finally {
      setBusy(false)
    }
  }

  return <dialog ref={dialog} onCancel={close} aria-label="模型设置">
    <form onSubmit={submit} key={kind}>
      <div className="row"><h2>模型设置</h2>
        <div className="switch">
          {(['text', 'speech'] as const).map(value =>
            <button key={value} type="button" disabled={busy} aria-pressed={kind === value} onClick={() => {
              if (kind === value) return
              setConfig(undefined)
              setMessage('')
              setKind(value)
            }}>{value === 'text' ? '文本' : '语音'}</button>)}
        </div>
      </div>
      {config && <>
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
      </>}
      {message && <p role="status">{message}</p>}
      <footer>
        {kind === 'text' && <button disabled={!config || busy} value="test">{busy ? '连接中…' : '测试连接'}</button>}
        <button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={!config || busy}>保存</button>
      </footer>
    </form>
  </dialog>
}
