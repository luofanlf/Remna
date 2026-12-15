import { useEffect, useRef, useState } from 'react'
import type { Draft, Source } from '../shared/document'
import { change, navigate, useView } from './store'

interface Row extends Draft { selected: boolean }

export function DraftList({ source, close }: { source: Source; close: () => void }) {
  const { library, deckId, settingsOpen } = useView()
  const [service, setService] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [completed, setCompleted] = useState(0)
  const [preferred, setPreferred] = useState(deckId ?? '')
  const [instruction, setInstruction] = useState('')
  const [ready, setReady] = useState(false)
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const run = useRef<string | null>(null)
  const total = source.sections.length
  const selected = rows.filter(row => row.selected)

  useEffect(() => {
    void window.remna.batch(source.id).then(batch => {
      setRows(batch.cards.map(card => ({ ...card, selected: !card.duplicate })))
      setCompleted(batch.completed)
      setReady(true)
    }).catch(() => setError('无法读取草稿'))
    return () => {
      if (run.current) void window.remna.stopGeneration(run.current)
      run.current = null
    }
  }, [source.id])

  useEffect(() => {
    if (settingsOpen) return
    let active = true
    void window.remna.settings('text').then(({ base, model }) => {
      if (active) setService(base ? model + '（' + new URL(base).host + '）' : '')
    }).catch(() => { if (active) setService('') })
    return () => { active = false }
  }, [settingsOpen])

  async function generate() {
    const token = crypto.randomUUID()
    run.current = token
    setRunning(true)
    setError('')
    try {
      let cursor = completed
      while (cursor < total && run.current === token) {
        const batch = await window.remna.generate({
          token, documentId: source.id, section: cursor, preferred, instruction
        })
        if (run.current !== token) return
        if (batch.completed <= cursor) throw new Error('任务进度未更新，请重新打开资料')
        setRows(old => {
          const edits = new Map(old.map(row => [row.id, row]))
          return batch.cards.map(card => edits.get(card.id) ?? { ...card, selected: !card.duplicate })
        })
        cursor = batch.completed
        setCompleted(cursor)
      }
    } catch (err) {
      if (run.current === token) setError(String(err).split('Error: ').pop() || '制卡失败，请重试')
    } finally {
      if (run.current === token) {
        setRunning(false)
        run.current = null
      }
    }
  }

  function update(id: string, patch: Partial<Row>) {
    setRows(previous => previous.map(row => row.id === id ? { ...row, ...patch } : row))
  }

  async function accept() {
    if (selected.some(item => !item.front.trim() || !item.back.trim() || !item.category.trim()))
      return setError('请将已选卡片的分类、正面和背面填写完整')
    setSaving(true)
    try {
      const cards = selected.map(({ id, front, back, category }) => ({ id, front, back, category }))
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
      <label>目标分类<select value={preferred} disabled={running} onChange={e => setPreferred(e.target.value)}>
        <option value="">AI 建议分类</option>
        {library.decks.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select></label>
      <label>出题要求<input maxLength={500} placeholder="例如，重点考察底层原理" disabled={running}
        value={instruction} onChange={e => setInstruction(e.target.value)} /></label>
      <small>共 {total} 段，已完成 {completed} 段。{service
        ? <>生成时向 {service} 发送当前片段、出题要求、分类和匹配的题目摘要。</>
        : '资料已保存在本机。配置文本模型后即可生成卡片。'}</small>
      {!service ? <button className="primary" onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
        : running ? <button onClick={() => {
        if (run.current) void window.remna.stopGeneration(run.current)
        run.current = null
        setRunning(false)
      }}>停止生成</button> : <button className="primary" disabled={saving} onClick={generate}>
        {completed ? '继续生成' : '生成卡片'}
      </button>}
    </>}
    {!!rows.length && <>
      <h2>卡片草稿 · {rows.length}</h2>
      <div className="drafts">
        {rows.map((row, i) => <section key={row.id}>
          <label className="row justify-start">
            <input type="checkbox" checked={row.selected} onChange={e => update(row.id, { selected: e.target.checked })} />
            卡片 {i + 1} {row.duplicate ? '· 已有相同问题' : ''}
          </label>
          <label>分类<input maxLength={60} value={row.category} onChange={e => update(row.id, { category: e.target.value })} /></label>
          <label>正面<textarea aria-label="正面" maxLength={4000} value={row.front} onChange={e => update(row.id, { front: e.target.value })} /></label>
          <label>背面<textarea aria-label="背面" maxLength={20000} value={row.back} onChange={e => update(row.id, { back: e.target.value })} /></label>
          <small>{source.sections[row.section].location}　{row.quote}</small>
        </section>)}
      </div>
      <button className="primary" disabled={saving || running || !selected.length} onClick={accept}>
        确认入库 {selected.length} 张
      </button>
    </>}
    {completed === total && !rows.length && <small>所有片段已处理，没有待确认的草稿。</small>}
    {error && <p role="alert">{error}</p>}
  </>
}
