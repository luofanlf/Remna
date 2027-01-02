import { useEffect, useRef, useState } from 'react'
import type { Batch, Draft, Source } from '../shared/document'
import { DirectionEditor } from './DirectionEditor'
import { DraftChecks } from './DraftChecks'
import { change, navigate, useView } from './store'

interface Row extends Draft { selected: boolean; matched?: boolean }

export function DraftList({ source, configured, close }: { source: Source; configured: boolean; close: () => void }) {
  const { library, deckId, backend } = useView()
  const [rows, setRows] = useState<Row[]>([])
  const [completed, setCompleted] = useState(0)
  const [preferred, setPreferred] = useState(deckId ?? '')
  const [instruction, setInstruction] = useState('')
  const [ready, setReady] = useState(false)
  const [running, setRunning] = useState(false)
  const [started, setStarted] = useState('')
  const [checkRevision, setCheckRevision] = useState(0)
  const [editedDuringRun, setEditedDuringRun] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const run = useRef<string | null>(null)
  const total = source.sections.length
  const selected = rows.filter(row => row.selected)

  function merge(batch: Batch) {
    setRows(previous => {
      const edits = new Map(previous.map(row => [row.id, row]))
      return batch.cards.map(card => edits.get(card.id) ?? { ...card, selected: !card.duplicate })
    })
    setCompleted(batch.completed)
    setReady(true)
  }

  useEffect(() => {
    if (backend !== 'ready') return
    let current = true
    void window.remna.batch(source.id).then(batch => {
      if (current && !run.current) merge(batch)
    }).catch(() => { if (current) setError('无法读取草稿') })
    return () => { current = false }
  }, [source.id, backend])

  useEffect(() => {
    return () => {
      if (run.current) void window.remna.cancelTask(run.current).catch(() => {})
      run.current = null
    }
  }, [source.id])

  async function generate() {
    if (run.current) return
    const taskId = crypto.randomUUID()
    run.current = taskId
    setStarted('')
    setEditedDuringRun(false)
    setRunning(true)
    setError('')

    let latest = completed
    async function refresh() {
      const batch = await window.remna.batch(source.id)
      if (run.current !== taskId || batch.completed < latest) return
      latest = batch.completed
      merge(batch)
    }

    try {
      const result = await window.remna.runTask({
        version: 1, method: 'cards.generate', taskId, documentId: source.id, preferred, instruction
      }, update => {
        if (update.type === 'started' && run.current === taskId) setStarted(taskId)
        if (update.type === 'progress' && update.completed < update.total && run.current === taskId) {
          // The terminal refresh below retries any failed intermediate read.
          void refresh().catch(() => {})
        }
      })
      if (run.current !== taskId || result.taskId !== taskId) return
      await refresh()
      if (result.type !== 'completed') setStarted('')
      if (result.type === 'failed') setError(result.message)
    } catch {
      if (run.current === taskId) {
        setStarted('')
        await refresh().catch(() => {})
        setError('制卡中断，已保留当前修改，请核对进度后重试')
      }
    } finally {
      if (run.current === taskId) {
        setRunning(false)
        run.current = null
      }
    }
  }

  function update(id: string, patch: Partial<Row>) {
    const edited = 'front' in patch || 'back' in patch || 'category' in patch
    if (edited) {
      if (running) setEditedDuringRun(true)
      else setCheckRevision(n => n + 1)
    }
    setRows(previous => previous.map(row => {
      // Editing one question may invalidate another row's within-batch match.
      const current = edited && row.matched ? { ...row, matched: false } : row
      return row.id === id ? { ...current, ...patch, ...('front' in patch && { duplicate: 0 }) } : current
    }))
  }

  function checked(matches: Set<string>, manual: boolean) {
    setRows(previous => previous.map(row => {
      if (matches.has(row.id)) return { ...row, matched: true, selected: false }
      return manual ? { ...row, matched: false, duplicate: 0 } : row
    }))
  }

  async function accept() {
    if (selected.some(item => !item.front.trim() || !item.back.trim() || !item.category.trim()))
      return setError('请将已选卡片的分类、正面和背面填写完整')
    setSaving(true)
    try {
      const cards = selected.map(({ id, front, back, category, matched, duplicate }) =>
        ({ id, front, back, category, ...(matched || duplicate ? { allowDuplicate: true } : {}) }))
      await change({ op: 'accept', documentId: source.id, cards })
      navigate({ deckId: null, today: false })
      close()
    } catch (err) {
      setError(String(err))
      setSaving(false)
    }
  }

  return <>
    {ready && completed < total && <>
      <label className="dialog-field">目标分类<select value={preferred} disabled={running} onChange={e => setPreferred(e.target.value)}>
        <option value="">AI 建议分类</option>
        {library.decks.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      {running && started ? <DirectionEditor key={started} taskId={started} documentId={source.id} completed={completed} />
        : <label className="dialog-field">出题要求<input maxLength={500} placeholder="例如，重点考察底层原理" disabled={running}
            value={instruction} onChange={e => setInstruction(e.target.value)} /></label>}
      <div className="row generation">
        {(running || completed > 0) && <progress aria-label="制卡进度" value={completed || undefined} max={total} />}
        {running ? <button className="outline-btn" onClick={() => {
            if (run.current) void window.remna.cancelTask(run.current).catch(() => setError('停止失败，请核对最新进度'))
          }}>停止生成</button>
          : !configured ? <button className="primary" onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
          : <button className="primary" aria-describedby="generation-scope" disabled={saving || backend !== 'ready'} onClick={generate}>
            {completed ? '继续生成' : '生成卡片'}
          </button>}
      </div>
    </>}
    {backend === 'ready' && <DraftChecks key={started + ':' + checkRevision} cards={rows}
      target={started ? { taskId: started, documentId: source.id } : undefined}
      running={running} onChecked={checked} editedDuringRun={editedDuringRun}
      recheck={rows.length && !saving ? () => ({ documentId: source.id,
        cards: rows.map(({ id, front, category }) => ({ id, front, category })) }) : undefined} />}
    {!!rows.length && <>
      <h3>卡片草稿 · {rows.length}</h3>
      <div className="drafts">
        {rows.map((row, i) => <section key={row.id}>
          <label className="row justify-start">
            <input type="checkbox" checked={row.selected} onChange={e => update(row.id, { selected: e.target.checked })} />
            卡片 {i + 1} {row.duplicate || row.matched ? '· 已有相同问题，勾选保留副本' : ''}
          </label>
          <label className="dialog-field">分类<input maxLength={60} value={row.category} onChange={e => update(row.id, { category: e.target.value })} /></label>
          <label className="dialog-field"><span>正面</span><textarea aria-label="正面" maxLength={4000} value={row.front} onChange={e => update(row.id, { front: e.target.value })} /></label>
          <label className="dialog-field"><span>背面</span><textarea aria-label="背面" maxLength={20000} value={row.back} onChange={e => update(row.id, { back: e.target.value })} /></label>
          <details>
            <summary>核对原文 · {source.sections[row.section].location}</summary>
            <p>{row.quote}</p>
          </details>
        </section>)}
      </div>
      <footer className="draft-actions">
        <button className="primary" disabled={saving || running || !selected.length || backend !== 'ready'} onClick={accept}>
          确认入库 {selected.length} 张
        </button>
      </footer>
    </>}
    {completed === total && !rows.length && <p role="status">暂无待确认的草稿</p>}
    {error && <p role="alert">{error}</p>}
  </>
}
