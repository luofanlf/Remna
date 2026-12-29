import { useView } from './store'
import { DraftList } from './DraftList'
import { useEffect, useRef, useState } from 'react'
import { FileText, Upload } from 'lucide-react'
import { splitText, type Section, type Source } from '../shared/document'
import { parseFile } from './parse'

export function ImportDialog({ close }: { close: () => void }) {
  const settingsOpen = useView(state => state.settingsOpen)
  const [service, setService] = useState<string>()
  const dialog = useRef<HTMLDialogElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [existing, setExisting] = useState<Pick<Source, 'id' | 'title'>[]>([])
  const [source, setSource] = useState<Source>()
  const [paste, setPaste] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    dialog.current?.showModal()
    void window.remna.documents().then(setExisting).catch(() => setMessage('无法读取本地资料'))
  }, [])

  useEffect(() => {
    if (settingsOpen) return
    let active = true
    void window.remna.settings('text').then(({ base, model }) => {
      if (active) setService(base ? model + '（' + new URL(base).host + '）' : '')
    }).catch(() => { if (active) setService('') })
    return () => { active = false }
  }, [settingsOpen])

  async function load(read: () => Promise<Source>, message = '') {
    setBusy(true)
    setMessage(message)
    try {
      const data = await read()
      setSource(data)
    } catch (err) {
      setMessage(String(err).split('Error: ').pop() || '导入失败')
    } finally {
      setBusy(false)
    }
  }

  async function add(title: string, sections: Section[]) {
    if (!sections.length) throw new Error('未提取到文字，请使用文本型 PDF 或粘贴内容')
    const result = await window.remna.addDocument({ title, sections })
    setMessage(result.existing ? '已找到相同内容，使用已有资料' : '已保存到本机')
    setExisting(await window.remna.documents())
    return result.source
  }

  return <dialog ref={dialog} onCancel={close} className="wide" aria-label="AI 制卡">
    <div className="import-pane">
      <div className="row"><h2 className="truncate">{source?.title ?? 'AI 制卡'}</h2>
        <button className="quiet shrink-0" onClick={close}>关闭</button>
      </div>
      {message && <p role="status">{message}</p>}
      {source ? <>
        <details>
          <summary>原文预览 · {source.sections.length} 段</summary>
          <div className="source">
            {source.sections.map((part,i) => <section key={i}>
              <small>{part.location}</small><p>{part.text}</p>
            </section>)}
          </div>
        </details>
        <DraftList source={source} service={service ?? ''} close={close} />
        <button onClick={() => { setSource(undefined); setMessage('') }}>返回资料列表</button>
      </> : <>
        <small>导入笔记或粘贴文本，AI 将生成卡片草稿。核对并确认后才会加入卡库。</small>
        {service === '' && <div className="row setup-note">
          <small>可以先预览资料，生成卡片需要文本模型。</small>
          <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
        </div>}
        <input hidden ref={file} type="file" aria-label="选择资料文件" accept=".md,.markdown,.txt,.pdf"
          onChange={event => {
            const selected = event.target.files?.[0]
            event.target.value = ''
            if (selected) void load(async () => add(selected.name, await parseFile(selected)), '正在读取…')
          }} />
        <button disabled={busy} className="outline-btn" onClick={() => file.current?.click()}>
          <Upload />选择 Markdown、TXT 或 PDF
        </button>
        <label>粘贴文本<textarea rows={5} value={paste} onChange={event => setPaste(event.target.value)} /></label>
        <button className="primary" disabled={busy || !paste.trim()} onClick={() =>
          load(() => add(paste.trim().split('\n')[0].slice(0, 40), splitText(paste)))}>保存并预览</button>
        {!!existing.length && <div><small>本地资料</small>
          {existing.map(doc => <button key={doc.id} disabled={busy} className="w-full justify-start"
            onClick={() => load(() => window.remna.document(doc.id))}><FileText /><span className="truncate">{doc.title}</span></button>)}
        </div>}
      </>}
    </div>
  </dialog>
}
