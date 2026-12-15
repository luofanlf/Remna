import { useState } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, Pencil, RotateCcw } from 'lucide-react'
import { intervalLabel } from '../shared/queue'
import type { CardSummary, Preview } from '../shared/library'
import type { EditCard } from './CardDialog'
import { change, useView } from './store'

interface Props {
  cards: CardSummary[]
  selected: string
  edit: (data: EditCard) => void
}

export function Study({ cards, selected, edit }: Props) {
  const today = useView(state => state.today)
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [back, setBack] = useState('')
  const [error, setError] = useState('')
  const index = cards.findIndex(card => card.id === selected)
  const card = cards[index]

  async function open(editing: boolean) {
    setError('')
    try {
      if (today && !editing) {
        const result = await window.remna.preview({ id: card.id, revision: card.revision })
        setPreview(result)
        setBack(result.back)
        return
      }
      const answer = await window.remna.answer({ id: card.id, revision: card.revision })
      if (useView.getState().selected !== selected) return
      if (editing) edit({ card, back: answer })
      else setBack(answer)
    } catch {
      setError('卡片已变更，请返回列表重新打开')
    }
  }

  async function rate(grade: number) {
    if (!preview || busy) return
    setBusy(true)
    try {
      await change({ op: 'rate', attempt: preview.attempt, grade })
    } catch (err) {
      setBack('')
      setPreview(undefined)
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  function move(delta: number) {
    const next = (index + delta + cards.length) % cards.length
    useView.setState({ selected: cards[next].id })
  }

  return <div className="study">
    <div className="row">
      <button className="quiet" onClick={() => useView.setState({ selected: null })}><ArrowLeft />返回列表</button>
      <button className="quiet" onClick={() => open(true)}><Pencil />编辑卡片</button>
    </div>
    <article className="flash">
      <div className="row">
        <small>{back ? '背面' : '正面'}</small>
        <div className="toolbar">
          <button disabled={cards.length === 1} aria-label="上一张" onClick={() => move(-1)}><ChevronLeft /></button>
          <small>{index + 1} / {cards.length}</small>
          <button disabled={cards.length === 1} aria-label="下一张" onClick={() => move(1)}><ChevronRight /></button>
        </div>
      </div>
      {back ? <>
        <h2>{card.front}</h2>
        <small>参考答案</small>
        <p>{back}</p>
        <button className="quiet" onClick={() => { setBack(''); setPreview(undefined) }}><RotateCcw />回到正面</button>
      </> : <>
        <div className="question"><h1>{card.front}</h1></div>
        <button className="primary" onClick={() => open(false)}>查看背面</button>
      </>}
      {error && <p role="alert">{error}</p>}
    </article>
    {preview && <section className="schedule">
      <small>下次复习 · FSRS</small>
      <div className="ratings">
        {preview.choices.map(({ grade, dueAt }) => <button key={grade} disabled={busy}
          title={new Date(dueAt).toLocaleString()} onClick={() => rate(grade)}>
          {['重来', '困难', '良好', '简单'][grade - 1]}
          <small>{intervalLabel(dueAt, preview.at)}</small>
        </button>)}
      </div>
    </section>}
  </div>
}
