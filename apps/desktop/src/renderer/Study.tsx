import { CardInterviewSource } from './InterviewRecord'
import type { Citation } from '../shared/document'
import { PageTurn } from './PageTurn'
import { VoiceInput } from './VoiceInput'
import type { GradePreview, Grading, Kind } from '../shared/ai'
import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, List, Mic, Pencil, Sparkles } from 'lucide-react'
import { intervalLabel } from './time'
import type { CardSummary, Preview } from '../shared/library'
import type { EditCard } from './CardDialog'
import { change, navigate, useView } from './store'

const ratings = ['重来', '困难', '良好', '简单']

interface Props {
  visible: boolean
  cards: CardSummary[]
  selected: string
  edit: (data: EditCard) => void
}

function useService(kind: Kind, enabled: boolean) {
  const [state, setState] = useState<'ready' | 'missing' | 'failed'>()
  useEffect(() => {
    if (!enabled) {
      setState(undefined)
      return
    }
    let current = true
    window.remna.settings(kind).then(({ base, model }) => {
      if (current) setState(base && model ? 'ready' : 'missing')
    }).catch(() => { if (current) setState('failed') })
    return () => { current = false }
  }, [kind, enabled])
  return enabled ? state : undefined
}

function FeedbackText({ value }: { value: GradePreview }) {
  return <>
    {value.feedback && <p>{value.feedback}</p>}
    {!!value.covered.length && <p>已答对　{value.covered.join('、')}</p>}
    {!!value.missing.length && <p>遗漏　{value.missing.join('、')}</p>}
    {!!value.errors.length && <p>需纠正　{value.errors.join('、')}</p>}
  </>
}

export function Study({ visible, cards, selected, edit }: Props) {
  const practice = useView(state => state.practice)
  const today = useView(state => state.today) && !practice
  const browsing = !today && !practice
  const [attempt] = useState(() => crypto.randomUUID())
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [citation, setCitation] = useState<Citation | null>(null)
  const [back, setBack] = useState('')
  const [turning, setTurning] = useState(false)
  const [opening, setOpening] = useState(false)
  const [setup, setSetup] = useState<Kind | null>(null)
  const prompt = useRef<HTMLDialogElement>(null)
  const [recording, setRecording] = useState(false)
  const [response, setResponse] = useState('')
  const [result, setResult] = useState<Grading>()
  const [draft, setDraft] = useState<GradePreview>()
  const [grading, setGrading] = useState(false)
  const suggested = result?.feedback.suggestedRating
  const settingsOpen = useView(state => state.settingsOpen)
  const backend = useView(state => state.backend)
  const speech = useService('speech', !settingsOpen && backend === 'ready')
  const text = useService('text', !settingsOpen && backend === 'ready')
  const issue = speech === 'failed' || text === 'failed' ? 'failed' : 'missing'
  useEffect(() => {
    if (backend !== 'ready' && preview && !busy) {
      setPreview(undefined)
      setBack('')
      setTurning(false)
      setResult(undefined)
      setError('复习预览已失效，连接恢复后请重新翻面')
    }
  }, [backend, preview, busy])
  useEffect(() => {
    if (setup) prompt.current?.showModal()
  }, [setup])
  const active = useRef<string | null>(null)
  function cancelGrade() {
    if (active.current) void window.remna.cancelTask(active.current).catch(() => {})
    active.current = null
    setDraft(undefined)
    setGrading(false)
  }
  useEffect(() => {
    if ((!visible || backend !== 'ready') && active.current) cancelGrade()
  }, [backend, visible])
  useEffect(() => () => {
    if (active.current) void window.remna.cancelTask(active.current).catch(() => {})
    active.current = null
  }, [])
  const [error, setError] = useState('')
  const index = cards.findIndex(card => card.id === selected)
  const card = cards[index]
  const deck = useView(state => state.library.decks.find(item => item.id === card.deckId))

  function reveal(answer: string) {
    setTurning(true)
    setBack(answer)
  }

  async function open(editing: boolean) {
    if (opening || turning) return
    setOpening(true)
    setError('')
    try {
      if (!editing) setCitation(await window.remna.citation(card.id))
      if (today && !editing) {
        const result = await window.remna.preview({ id: card.id, revision: card.revision })
        setPreview(result)
        reveal(result.back)
        return
      }
      const answer = await window.remna.answer({ id: card.id, revision: card.revision })
      if (useView.getState().selected !== selected) return
      if (editing) edit({ card, back: answer })
      else reveal(answer)
    } catch {
      setError('卡片已变更，请返回列表重新打开')
    } finally {
      setOpening(false)
    }
  }

  async function submit() {
    if (grading || !response.trim()) return
    const taskId = crypto.randomUUID()
    active.current = taskId
    setGrading(true)
    setError('')
    try {
      const result = await window.remna.runTask({
        version: 1, method: 'answer.grade', taskId,
        card: { id: card.id, revision: card.revision }, response
      }, update => {
        if (update.type === 'preview' && update.taskId === taskId && active.current === taskId) {
          setDraft(update.preview)
        }
      })
      if (active.current !== taskId || result.taskId !== taskId || result.type === 'cancelled') return
      if (result.type === 'failed') return setError(result.message)
      if (result.method !== 'answer.grade') throw new Error()
      setDraft(undefined)
      setResult({ response, feedback: result.feedback })
      await open(false)
    } catch {
      if (active.current === taskId) setError('批改失败，请重试或查看背面自评')
    } finally {
      if (active.current === taskId) {
        active.current = null
        setDraft(undefined)
        setGrading(false)
      }
    }
  }

  async function rate(grade: number) {
    if (busy || turning || !back || browsing) return
    setBusy(true)
    setError('')
    try {
      if (practice) {
        await change({ op: 'practice', id: card.id, revision: card.revision, attempt, grade, result })
      } else if (preview) {
        await change({ op: 'rate', attempt: preview.attempt, grade, result })
      }
    } catch (err) {
      if (today) {
        setBack('')
        setResult(undefined)
        setPreview(undefined)
      }
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  function move(delta: number) {
    const next = (index + delta + cards.length) % cards.length
    useView.setState({ selected: cards[next].id })
  }

  const locked = grading || recording || opening
  const unavailable = backend !== 'ready'
  function flip() {
    if (locked || turning || unavailable) return
    setResult(undefined)
    void open(false)
  }

  function heading(answer: boolean) {
    return (
      <div className="row">
        <small className="truncate">{answer ? '参考答案' : deck?.name}</small>
        <div className="toolbar">
          {browsing && <button disabled={turning || cards.length === 1} aria-label="上一张" onClick={() => move(-1)}><ChevronLeft /></button>}
          <small>{today ? `剩余 ${cards.length} 张` : `${index + 1} / ${cards.length}`}</small>
          {browsing && <button disabled={turning || cards.length === 1} aria-label="下一张" onClick={() => move(1)}><ChevronRight /></button>}
        </div>
      </div>
    )
  }

  return <div className={turning ? 'study revealed turning' : back ? 'study revealed' : 'study'}>
    <div className="row study-bar">
      <button className="quiet" onClick={() => navigate()}>
        {today ? <><List />今日清单</> : <><ArrowLeft />{practice ? '结束加练' : '返回列表'}</>}
      </button>
      {practice ? <small>自由加练 · 保留原复习时间</small> :
        <div className="toolbar">
          <small>{today ? '今日复习' : '浏览卡片'}</small>
          <button className="quiet" aria-label="编辑卡片" title="编辑卡片" disabled={turning || locked || unavailable}
            onClick={() => open(true)}><Pencil /></button>
        </div>}
    </div>
    <article className="flash">
      {(!back || turning) && <PageTurn disabled={locked || unavailable} turning={turning} reveal={flip} finish={() => setTurning(false)}>
        {heading(false)}
        <div className="question"><h1>{card.front}</h1></div>
        <button disabled={locked || unavailable} className="outline-btn" onClick={flip}>查看背面</button>
      </PageTurn>}
      {back && heading(true)}
      {back && <div className="card-back">
        <h2>{card.front}</h2>
        <p className="reference-answer">{back}</p>
        {citation && <details><summary className="quiet">原文出处 · {citation.title} · {citation.location}</summary>
          <p>{citation.quote}</p></details>}
        {visible && !citation && <CardInterviewSource card={card} />}
        {response.trim() && <div className="feedback">
          <small>你的回答</small><p>{result?.response ?? response}</p>
        </div>}
        {result && <div className="feedback">
          <small>AI 批改</small><FeedbackText value={result.feedback} />
        </div>}
      </div>}
      {error && <p role="alert">{error}</p>}
    </article>
    {!back && <>
      <div className="answer-box">
        <textarea aria-label="你的回答" value={response} maxLength={20000} disabled={locked}
          rows={3} placeholder="试着用自己的话回答…" onChange={event => setResponse(event.target.value)} />
        {response.length > 20000 && <p role="alert">请将回答缩短到 20000 字以内</p>}
        {grading ? <section className="grade-preview" aria-label="批改预览">
          <div className="row">
            <span role="status"><Sparkles size={15} />{draft ? '反馈预览 · 批改中' : 'AI 正在批改'}</span>
            <button disabled={opening} onClick={cancelGrade}>取消批改</button>
          </div>
          {draft && <div className="preview-text"><FeedbackText value={draft} /></div>}
        </section> : <div className="row">
          {visible && speech === 'ready' ? <VoiceInput disabled={opening || unavailable} setBusy={setRecording}
            append={text => setResponse(previous => previous ? previous + ' ' + text : text)} />
            : <button disabled={speech !== 'missing' || opening} onClick={() => setSetup('speech')}><Mic />语音输入</button>}
          <button className="primary" disabled={!text || text === 'failed' || opening || recording || (text === 'ready' && (!response.trim() || response.length > 20000))}
            onClick={() => text === 'ready' ? void submit() : setSetup('text')}><Sparkles />AI 批改</button>
        </div>}
      </div>
      {(speech === issue || text === issue) && <div className="model-hint">
        <small role={issue === 'failed' ? 'status' : undefined}>
          {speech === issue && text === issue ? '语音与批改' : speech === issue ? '语音输入' : 'AI 批改'}
          {issue === 'failed' ? '设置读取失败' : '尚未配置'}
        </small>
        <button onClick={() => useView.setState({ settingsOpen: text === issue ? 'text' : 'speech' })}>去设置</button>
      </div>}
    </>}
    {setup && <dialog ref={prompt} aria-labelledby="setup-title" onCancel={() => setSetup(null)}>
      <div className="import-pane">
        <h2 id="setup-title">{setup === 'speech' ? '启用语音输入' : '启用 AI 批改'}</h2>
        <p>{setup === 'speech'
          ? '先配置语音转写服务。录音结束后，转写的文字会填入回答框，你可以编辑或直接翻面自评。'
          : '配置文本模型后，即可用参考答案核对你的回答。也可以直接查看背面，自己核对。'}</p>
        <footer>
          <button onClick={() => setSetup(null)}>稍后</button>
          <button className="primary" onClick={() => {
            useView.setState({ settingsOpen: setup })
            setSetup(null)
          }}>{setup === 'speech' ? '配置语音服务' : '配置文本模型'}</button>
        </footer>
      </div>
    </dialog>}
    {back && (practice || preview) && <section className="schedule">
      <div className="row"><small>{practice ? '本次熟练度' : '下次复习 · FSRS'}</small>
        {suggested && <small>AI 建议 · {suggested === 'again' ? '重来' : '良好'}</small>}
      </div>
      <div className="ratings">
        {ratings.map((label, i) => {
          const grade = i + 1
          const choice = preview?.choices.find(item => item.grade === grade)
          return <button key={grade} disabled={busy || turning || unavailable} onClick={() => rate(grade)}
            title={choice && new Date(choice.dueAt).toLocaleString()}>
            {label}
            {preview && choice && <small>{intervalLabel(choice.dueAt, preview.at)}</small>}
          </button>
        })}
      </div>
    </section>}
  </div>
}
