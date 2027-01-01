import { useView } from './store'
import { InterviewPanel } from './InterviewPanel'
import { DraftList } from './DraftList'
import { useEffect, useRef, useState } from 'react'
import { FileText, FolderOpen, Upload } from 'lucide-react'
import type { WorkspaceSelection } from '../shared/library'
import type { DocumentFormat, DocumentImport, Source } from '../shared/document'

export function ImportDialog({ close }: { close: () => void }) {
  const settingsOpen = useView(state => state.settingsOpen)
  const backend = useView(state => state.backend)
  const [workspace, setWorkspace] = useState<WorkspaceSelection>()
  const selection = useRef<WorkspaceSelection | undefined>(undefined)
  const mounted = useRef(false)
  const [projectMode, setProjectMode] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState<'close' | 'switch'>()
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
    mounted.current = true
    dialog.current?.showModal()
    void window.remna.documents().then(setExisting).catch(() => setMessage('无法读取本地资料'))
    return () => {
      mounted.current = false
      if (selection.current) void window.remna.releaseWorkspace(selection.current.id).catch(() => {})
    }
  }, [])

  useEffect(() => {
    if (discard) dialog.current?.scrollTo({ top: 0 })
  }, [discard])

  useEffect(() => {
    if (backend !== 'ready') {
      selection.current = undefined
      setWorkspace(undefined)
    }
  }, [backend])

  async function release() {
    const before = selection.current
    if (!before) return
    await window.remna.releaseWorkspace(before.id)
    if (before === selection.current) {
      selection.current = undefined
      setWorkspace(undefined)
    }
  }

  function exit(action: 'close' | 'switch', confirmed = false) {
    if (!confirmed && dirty) return setDiscard(action)
    if (action === 'close') return close()
    setDiscard(undefined)
    setDirty(false)
    setMessage('')
    setProjectMode(false)
    void release().catch(() => setMessage('未能解除项目关联，请关闭制卡窗口'))
  }

  async function changeWorkspace() {
    setBusy(true)
    setMessage('')
    try {
      if (workspace) {
        await release()
      } else {
        const picked = await window.remna.selectWorkspace()
        if (!picked) return
        if (!mounted.current) return await window.remna.releaseWorkspace(picked.id)
        selection.current = picked
        setWorkspace(picked)
      }
    } catch {
      setMessage('工作目录操作失败，请检查访问权限后重试')
    } finally { setBusy(false) }
  }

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

  const picker = <div className="row">
    <span className="truncate text-sm">{workspace ? '只读目录 · ' + workspace.name : '项目工作目录'}</span>
    <button className="outline-btn shrink-0" disabled={busy || backend !== 'ready'} onClick={changeWorkspace}>
      <FolderOpen />{workspace ? '解除关联' : '选择文件夹'}
    </button>
  </div>

  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); exit('close') }}
    className={projectMode ? 'wide project-dialog' : 'wide'} aria-label="AI 制卡">
    <div className="import-pane">
      <div className="row"><h2 className="truncate">{source?.title ?? pending?.preview.title ?? 'AI 制卡'}</h2>
        {!source && !pending && <div className="switch">
          <button aria-pressed={!projectMode} disabled={busy} onClick={() => { if (projectMode) exit('switch') }}>导入资料</button>
          <button aria-pressed={projectMode} disabled={busy} onClick={() => { setProjectMode(true); setMessage('') }}>项目面试</button>
        </div>}
        <button className="quiet shrink-0" onClick={() => exit('close')}>关闭</button>
      </div>
      {message && <p role="status">{message}</p>}
      {discard && <div className="row setup-note" role="alert">
        <small>尚有未提交的内容，离开后将丢失。</small>
        <button onClick={() => setDiscard(undefined)}>继续编辑</button>
        <button onClick={() => exit(discard, true)}>放弃并离开</button>
      </div>}
      {projectMode ? <InterviewPanel endpoint={endpoint} workspace={workspace} picker={picker}
        selecting={busy || !!discard} release={release} onDirty={setDirty} /> : pending ? <>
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
        <div className="grid gap-1 border-t border-neutral-500/20 pt-3">
          {picker}
          <small>仅本次窗口有效。资料制卡不会读取目录。切换到项目面试并确认后才会使用。</small>
        </div>
        {!!existing.length && <div><small>本地资料</small>
          {existing.map(doc => <button key={doc.id} disabled={busy} className="w-full justify-start"
            onClick={() => load(() => window.remna.document(doc.id))}><FileText /><span className="truncate">{doc.title}</span></button>)}
        </div>}
      </>}
    </div>
  </dialog>
}
