import { useEffect, useRef, useState } from 'react'
import { change, navigate } from './store'

export function BackupDialog({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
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

  return <dialog ref={dialog} onCancel={close} aria-label="备份与恢复">
    <div className="import-pane">
      <div className="row"><h2>备份与恢复</h2><button onClick={close}>关闭</button></div>
      <p>备份未加密，包含卡片及其中的项目内容、学习历史、资料原文和资料草稿。</p>
      <p>学习会话、工具记录、密钥和录音不会导出。面试项目及其关联、问答、复盘、面试草稿和来源链接仅保存在本机，恢复备份时会被清除。</p>
      <button className="primary" disabled={busy} onClick={() => run(false)}>导出备份</button>
      <button className="outline-btn" disabled={busy} onClick={() => run(true)}>恢复备份</button>
      {message && <p role="status">{message}</p>}
    </div>
  </dialog>
}
