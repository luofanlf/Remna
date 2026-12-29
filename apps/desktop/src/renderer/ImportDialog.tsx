import { useView } from './store'
import { DraftList } from './DraftList'
import { useEffect, useRef, useState } from 'react'
import { FileText, Upload } from 'lucide-react'
import { splitText, type DocumentFormat, type DocumentImport, type Section, type Source } from '../shared/document'
import { parseFile } from './parse'

export function ImportDialog({ close }: { close: () => void }) {
  const settingsOpen = useView(state => state.settingsOpen)
  const [service, setService] = useState<string>()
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
      if (active) setService(base ? model + '（' + new URL(base).host + '）' : '')
    }).catch(() => { if (active) setService('') })
    return () => { active = false }
  }, [settingsOpen])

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

  async function add(title: string, sections: Section[]) {
    if (!sections.length) throw new Error('未提取到文字，请使用文本型 PDF 或粘贴内容')
    const result = await window.remna.addDocument({ title, sections })
    setMessage(result.existing ? '已找到相同内容，使用已有资料' : '已保存到本机')
    setExisting(await window.remna.documents())
    return result.source
  }

  async function upload(title: string, bytes: Uint8Array, format: DocumentFormat, pdf?: File, expectedId?: string) {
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
    if (!window.remna.v2) return add(file.name, await parseFile(file))
    if (file.size > 50_000_000) throw new Error('请选择 50 MB 以内的文件')
    const format = file.name.split('.').pop()?.toLowerCase()
    if (format !== 'txt' && format !== 'md' && format !== 'markdown' && format !== 'pdf')
      throw new Error('支持 TXT、Markdown 和文本 PDF')
    return upload(file.name, new Uint8Array(await file.arrayBuffer()), format, file, expectedId)
  }

  function importPaste() {
    const title = Array.from(paste.trim().split('\n', 1)[0]).slice(0, 40).join('')
    return window.remna.v2
      ? upload(title, new TextEncoder().encode(paste), 'txt')
      : add(title, splitText(paste))
  }

  return <dialog ref={dialog} onCancel={close} className="wide" aria-label="AI 制卡">
    <div className="import-pane">
      <div className="row"><h2 className="truncate">{source?.title ?? pending?.preview.title ?? 'AI 制卡'}</h2>
        <button className="quiet shrink-0" onClick={close}>关闭</button>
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
            if (selected) void load(() => importFile(selected), '正在读取…')
          }} />
        <button disabled={busy} className="outline-btn" onClick={() => file.current?.click()}>
          <Upload />选择 Markdown、TXT 或 PDF
        </button>
        <label>粘贴文本<textarea rows={5} value={paste} onChange={event => setPaste(event.target.value)} /></label>
        <button className="primary" disabled={busy || !paste.trim()} onClick={() =>
          load(importPaste, '正在保存…')}>保存并预览</button>
        {!!existing.length && <div><small>本地资料</small>
          {existing.map(doc => <button key={doc.id} disabled={busy} className="w-full justify-start"
            onClick={() => load(() => window.remna.document(doc.id))}><FileText /><span className="truncate">{doc.title}</span></button>)}
        </div>}
      </>}
    </div>
  </dialog>
}
