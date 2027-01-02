import { useView } from './store'
import { DraftList } from './DraftList'
import { useEffect, useRef, useState } from 'react'
import { FileText, Upload, X } from 'lucide-react'
import type { DocumentFormat, DocumentImport, Source } from '../shared/document'

export function ImportDialog({ close }: { close: () => void }) {
  const settingsOpen = useView(state => state.settingsOpen)
  const backend = useView(state => state.backend)
  const [endpoint, setEndpoint] = useState<{ base: string; model: string }>()
  const service = endpoint?.base ? endpoint.model + '（' + new URL(endpoint.base).host + '）' : endpoint && ''
  const dialog = useRef<HTMLDialogElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [existing, setExisting] = useState<Pick<Source, 'id' | 'title'>[]>([])
  const [source, setSource] = useState<Source>()
  const [pending, setPending] = useState<{ file: File; preview: DocumentImport }>()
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
      if (active) setEndpoint(URL.canParse(base) ? { base, model } : { base: '', model: '' })
    }).catch(() => { if (active) setEndpoint({ base: '', model: '' }) })
    return () => { active = false }
  }, [settingsOpen, backend])

  async function load(read: () => Promise<Source | undefined>, message = '') {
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

  async function upload(title: string, bytes: Uint8Array, format: DocumentFormat, pdf?: File, expectedId?: string) {
    if (bytes.byteLength > 50_000_000) throw new Error('请选择 50 MB 以内的资料')
    const result = await window.remna.importDocument(title, bytes, format, expectedId)
    if (result.requiresConfirmation) {
      if (!pdf) throw new Error('资料内容发生变化，请重新选择文件')
      setPending({ file: pdf, preview: result })
      setMessage('请核对提取的文字和页码。确认后将另存为新资料，不覆盖已有资料或生成进度。')
      return
    }
    setPending(undefined)
    setMessage(result.existing ? '已找到相同内容，使用已有资料' : '已保存到本机')
    setExisting(await window.remna.documents())
    return window.remna.document(result.id)
  }

  async function importFile(file: File, expectedId?: string) {
    if (file.size > 50_000_000) throw new Error('请选择 50 MB 以内的文件')
    const format = file.name.split('.').pop()?.toLowerCase()
    if (format !== 'txt' && format !== 'md' && format !== 'markdown' && format !== 'pdf')
      throw new Error('支持 TXT、Markdown 和文本 PDF')
    return upload(file.name, new Uint8Array(await file.arrayBuffer()), format, file, expectedId)
  }

  function importPaste() {
    const title = Array.from(paste.trim().slice(0, 80).split('\n', 1)[0]).slice(0, 40).join('')
    return upload(title, new TextEncoder().encode(paste), 'txt')
  }

  return <dialog ref={dialog} onCancel={close} className="wide" aria-label="AI 制卡">
    <div className="import-pane">
      <div className="row"><h2 className="truncate">{source?.title ?? pending?.preview.title ?? '从笔记制卡'}</h2>
        {source && <button className="quiet shrink-0 ml-auto" onClick={() => { setSource(undefined); setMessage('') }}>返回资料列表</button>}
        <button className="shrink-0" aria-label="关闭" onClick={close}><X /></button>
      </div>
      {message && <p role="status">{message}</p>}
      {pending ? <>
        <small>PDF 提取预览 · 共 {pending.preview.total} 段</small>
        <div className="source">
          {pending.preview.sample.map((part, index) => <section key={index}>
            <small>{part.location}</small><p>{part.text}</p>
          </section>)}
        </div>
        <footer>
          <button disabled={busy} onClick={() => { setPending(undefined); setMessage('') }}>取消</button>
          <button className="primary" disabled={busy} onClick={() =>
            load(() => importFile(pending.file, pending.preview.id), '正在保存…')}>确认导入 PDF</button>
        </footer>
      </> : source ? <>
        <details>
          <summary>原文预览 · {source.sections.length} 段</summary>
          <div className="source">
            {source.sections.map((part,i) => <section key={i}>
              <small>{part.location}</small><p>{part.text}</p>
            </section>)}
          </div>
        </details>
        <DraftList source={source} service={service ?? ''} close={close} />
      </> : <>
        <input hidden ref={file} type="file" aria-label="选择资料文件" accept=".md,.markdown,.txt,.pdf"
          onChange={event => {
            const selected = event.target.files?.[0]
            event.target.value = ''
            if (selected) void load(() => importFile(selected), '正在读取…')
          }} />
        <textarea aria-label="粘贴文本" placeholder="粘贴文本…" rows={5} value={paste} onChange={event => setPaste(event.target.value)} />
        <div className="row">
          <button disabled={busy} className="outline-btn" onClick={() => file.current?.click()}>
            <Upload />选择 Markdown、TXT 或 PDF
          </button>
          <button className="primary" disabled={busy || !paste.trim()} onClick={() =>
            load(importPaste, '正在保存…')}>保存并预览</button>
        </div>
        {service === '' && <div className="row setup-note">
          <small>可以先预览资料，生成卡片需要文本模型。</small>
          <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
        </div>}
        {!!existing.length && <section className="local-sources"><h3>本地资料</h3>
          {existing.map(doc => <button key={doc.id} disabled={busy}
            onClick={() => load(() => window.remna.document(doc.id))}><FileText /><span className="truncate">{doc.title}</span></button>)}
        </section>}
      </>}
    </div>
  </dialog>
}
