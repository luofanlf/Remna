import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { change, navigate, useView } from './store'

export function BackupDialog({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const total = useView(state => state.library.total)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])

  async function run(restore: boolean) {
    setBusy(true)
    setMessage('')
    try {
      const result = await window.remna.backup(restore)
      if (restore && result) {
        navigate({ today: false, deckId: null })
        await change({ op: 'list' })
      }
      setMessage(result)
    } catch (err) {
      setMessage(String(err).split('Error: ').pop() || '备份操作失败')
    } finally {
      setBusy(false)
    }
  }

  return <dialog ref={dialog} onCancel={close} className="wide" aria-label="备份与恢复">
    <div className="import-pane">
      <div className="row"><h2>备份与恢复</h2><button aria-label="关闭" onClick={close}><X /></button></div>
      <section className="backup-action">
        <details>
          <summary>备份范围 · {total} 张卡片 · 未加密</summary>
          <p>含卡片、学习记录、资料原文和资料草稿。面试项目及其关联、问答、复盘、面试草稿和来源链接仅保存在本机。学习会话、工具记录、密钥和录音不会导出。</p>
        </details>
        <button className="primary" disabled={busy} onClick={() => run(false)}>导出备份</button>
      </section>
      <section className="backup-action">
        <span>恢复会覆盖当前卡库，清除本机的面试项目和学习会话。</span>
        <button className="outline-btn" disabled={busy} onClick={() => run(true)}>恢复备份</button>
      </section>
      {message && <p role="status">{message}</p>}
    </div>
  </dialog>
}
