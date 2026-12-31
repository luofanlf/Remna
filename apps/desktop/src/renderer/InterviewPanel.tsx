import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ChevronRight, History, LoaderCircle, Pause } from 'lucide-react'
import type { WorkspaceSelection } from '../shared/library'
import type { Interview, InterviewSummary } from '../shared/interview'
import { useView } from './store'
import { DeckDialog } from './DeckDialog'
import { DirectionEditor } from './DirectionEditor'
import { useInterview, type InterviewController } from './useInterview'
import { InterviewRecord } from './InterviewRecord'
import { InterviewReport } from './InterviewReport'
import './interview.css'

interface Consent {
  endpoint?: { base: string; model: string }
  workspace?: WorkspaceSelection
  picker: ReactNode
}

interface Props extends Consent {
  selecting: boolean
  release: () => Promise<void>
  onDirty: (dirty: boolean) => void
}

interface Controls {
  ui: InterviewController
  disabled: boolean
}

function Access({ workspace, endpoint, picker, ui, disabled }: Consent & Controls) {
  const { session } = ui
  const decks = useView(state => state.library.decks)
  const active = useView(state => state.deckId)
  const [topic, setTopic] = useState('')
  const [preferred, setPreferred] = useState('')
  const [creating, setCreating] = useState(false)
  const deckId = preferred || active || decks[0]?.id || ''
  const ready = !!endpoint?.base && !!endpoint.model

  function authorize() {
    if (!workspace || !ready) return
    const consent = { workspaceId: workspace.id, base: endpoint.base, model: endpoint.model }
    if (session) void ui.command({ action: 'resume', ...consent })
    else void ui.command({ action: 'create', ...consent, topic, deckId }, true)
  }

  return <>
    <fieldset disabled={disabled} className="grid gap-3">
      {session ? <div className="project-note">
        <strong>已暂停</strong>
        <p>仅回看无需授权。继续前请重新选择「{session.project}」原目录。</p>
        <small>上次服务 · {session.service}</small>
        {!!session.turns.at(-1)?.direction && <p>上次方向 · {session.turns.at(-1)?.direction}</p>}
      </div> : <p>围绕你的代码练习回答，再从复盘里选知识点做成卡片。</p>}
      {picker}
      {!session && <>
        <label>面试主题<textarea maxLength={500} rows={2} value={topic} onChange={event => setTopic(event.target.value)}
          placeholder="例如，练习讲清楚项目怎样从中断的位置继续制卡" /></label>
        <div className="row items-end">
          <label className="grow min-w-0">目标分类<select value={deckId} onChange={event => setPreferred(event.target.value)}>
            {!decks.length && <option value="">请先新建分类</option>}
            {decks.map(deck => <option key={deck.id} value={deck.id}>{deck.name}</option>)}
          </select></label>
          <button className="outline-btn shrink-0" onClick={() => setCreating(true)}>新建分类</button>
        </div>
      </>}
      {ready ? <>
        <div className="project-note">
          <p>接收服务 · {endpoint.model} · {endpoint.base}</p>
          <small>{session ? '确认恢复即同意此服务接收本场历史。' : '每场最多 10 题，含追问。'}
            确认后助手可只读所选目录，将文件名、代码片段、面试主题和已提交的回答发送至该服务，调用可能计费。</small>
        </div>
        <button className="primary" onClick={authorize}
          disabled={!workspace || (!session && (!topic.trim() || !deckId))}>
          {session ? '确认恢复面试' : '确认开始面试'}
        </button>
      </> : <div className="row setup-note">
        <small>请先配置接收问答和代码的文本模型。</small>
        <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
      </div>}
    </fieldset>
    {creating && <DeckDialog close={() => { setCreating(false); setPreferred('') }} />}
  </>
}

const phases = { next: '待出题', answer: '待回答', review: '问答记录', reported: '已复盘', ended: '已结束' }
function HistoryList({ ui, disabled }: Controls) {
  const [page, setPage] = useState(0)
  const [records, setRecords] = useState<InterviewSummary[]>([])
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const backend = useView(state => state.backend)
  useEffect(() => {
    if (backend !== 'ready') return
    let live = true
    setError(false)
    setRecords([])
    void window.remna.interviews(page * 20).then(rows => {
      if (live) setRecords(rows)
    }).catch(() => { if (live) setError(true) })
    return () => { live = false }
  }, [page, retry, backend])
  if (!records.length && !page && !error) return null
  return <div className="project-history">
    <h3><History size={15} /> 本机面试记录</h3>
    {records.map(record => <button key={record.sessionId} disabled={disabled}
      onClick={() => ui.open({ sessionId: record.sessionId })}>
      <span className="truncate">{record.topic}<small className="block truncate">
        {record.project} · {new Date(record.createdAt).toLocaleString()}
      </small></span>
      <small className="ml-auto shrink-0">{phases[record.phase]}</small>
      <ChevronRight />
    </button>)}
    {error && <button onClick={() => setRetry(value => value + 1)}>读取失败，重新加载记录</button>}
    <footer>
      {page > 0 && <button onClick={() => setPage(page - 1)}>上一页</button>}
      {records.length === 20 && <button onClick={() => setPage(page + 1)}>下一页</button>}
    </footer>
  </div>
}

interface SessionProps extends Controls {
  session: Interview
  dirty: (value: boolean) => void
}

function Questions({ session, disabled, ui, dirty }: SessionProps) {
  const [answer, setAnswer] = useState('')
  const [discard, setDiscard] = useState<'skip' | 'stop'>()
  const { turns, remaining, grantId, sessionId, phase } = session
  const last = turns.at(-1)
  const current = phase === 'answer' ? last : undefined
  const prior = current ? turns.slice(0, -1) : turns
  useEffect(() => {
    setAnswer('')
    setDiscard(undefined)
    dirty(false)
  }, [current?.turnId, dirty])
  const focuses = [...new Set(turns.map(turn => turn.focus))]

  function skipOrStop(action: 'skip' | 'stop') {
    if (answer.trim() && action !== discard) return setDiscard(action)
    if (action === 'skip' && current) void ui.command({ action, turnId: current.turnId }, true)
    else void ui.command({ action: 'stop' })
  }

  return <>
    <div className="grid gap-1">
      <div className="row"><small>已问 {turns.length} 题 · 还可问 {remaining} 题</small>
        <progress aria-label="提问进度" value={turns.length} max={turns.length + remaining} /></div>
      {!!focuses.length && <small>已问考点 · {focuses.join('、')}</small>}
      {session.truncated && <small>本次仅使用{session.contextStart ? '第 ' + session.contextStart + ' 题起的' : '部分'}上下文，完整记录保留在本机。</small>}
    </div>
    {current && <div className="grid gap-2">
      <small>第 {turns.length} 题{current.parentTurnId && ' · 追问'}{current.direction && ' · ' + current.direction}</small>
      <h2 className="project-question">{current.question}</h2>
      {!grantId && answer && <div className="project-note">
        <small>尚未提交，仅在本窗口保留</small>
        <p>{answer}</p>
      </div>}
      {grantId && <textarea aria-label="面试回答" rows={4} maxLength={4000}
        value={answer} placeholder="用自己的话解释，尽量结合具体实现…" disabled={disabled}
        onChange={event => {
          setAnswer(event.target.value)
          dirty(!!event.target.value.trim())
          setDiscard(undefined)
        }} />}
    </div>}
    {grantId && !!remaining && <DirectionEditor key={grantId} sessionId={sessionId} grantId={grantId}
      completed={session.revision} started={ui.started} />}
    {grantId && !ui.pending && <>
      {discard ? <div className="row setup-note">
        <small>当前回答尚未提交，确定要放弃吗？</small>
        <button onClick={() => setDiscard(undefined)}>继续编辑</button>
        <button disabled={disabled} onClick={() => skipOrStop(discard)}>{discard === 'skip' ? '放弃并跳过' : '放弃并结束提问'}</button>
      </div> : <footer>
        <button className="quiet mr-auto" disabled={disabled} onClick={() => skipOrStop('stop')}>结束提问</button>
        {current ? <>
          <button disabled={disabled} onClick={() => skipOrStop('skip')}>跳过这题</button>
          <button disabled={!answer.trim() || disabled} className={remaining ? 'outline-btn' : 'primary'}
            onClick={() => ui.command({ action: 'answer', turnId: current.turnId, text: answer, finish: true })}>提交并结束</button>
          {!!remaining && <button className="primary" disabled={!answer.trim() || disabled}
            onClick={() => ui.command({ action: 'answer', turnId: current.turnId, text: answer, finish: false }, true)}>提交并继续</button>}
        </> : <button className="primary" disabled={disabled} onClick={() => ui.run({ action: 'next' })}>
          {turns.length ? '继续提问' : '请求首题'}
        </button>}
      </footer>}
    </>}
    {!!prior.length && <details><summary>已完成的问答 · {prior.length} 题</summary>
      <InterviewRecord sessionId={sessionId} turns={prior} showEvidence={false} />
    </details>}
  </>
}

const running = { next: '正在出题', review: '正在复盘', cards: '正在生成草稿', loading: '读取本机记录', saving: '保存中' }

export function InterviewPanel({ selecting, release, onDirty, ...access }: Props) {
  const ui = useInterview(release)
  const { session, pending, started, error, notice, progress, recover } = ui
  const backend = useView(state => state.backend)
  const [confirm, setConfirm] = useState<'end' | 'delete' | 'back'>()
  const [modified, setModified] = useState(false)
  const [typing, setTyping] = useState(false)
  const disabled = !!pending || selecting || backend !== 'ready'
  const asking = session?.phase === 'answer' || session?.phase === 'next'
  const controls = { ui, disabled }
  useEffect(() => { onDirty(modified || typing) }, [modified, typing, onDirty])
  useEffect(() => {
    if (!session || !asking) setTyping(false)
  }, [session, asking])

  function back() {
    if (modified || typing) return setConfirm('back')
    void ui.leave()
  }

  async function proceed(action: 'end' | 'delete' | 'back') {
    setConfirm(undefined)
    if (action === 'back') {
      if (!await ui.leave()) return
    } else if (!await ui.command({ action })) return
    setModified(false)
    setTyping(false)
  }

  return <div className="project grid gap-4">
    {backend !== 'ready' && <p role="alert">本地后端已断开。请保留未提交的文字，重连后核对记录并重新授权。</p>}
    {error && <div className="row setup-note">
      <p role="alert">{error}</p>
      {(recover || session) && <button disabled={disabled} onClick={() =>
        ui.open(recover ?? { sessionId: session!.sessionId, ...(session?.batch && { batchId: session.batch.id }) })}>刷新记录</button>}
    </div>}
    {notice && <p className="project-note" role="status">{notice}</p>}
    {pending && <div className="row setup-note">
      <span role="status" className="toolbar"><LoaderCircle size={16} />{running[pending]} {progress}</span>
      {started && <button onClick={ui.cancel}>停止生成</button>}
    </div>}
    {!session ? <>
      <Access {...access} {...controls} />
      <HistoryList {...controls} />
    </> : <>
      <div>
        <div className="row">
          <button className="quiet" disabled={disabled} onClick={back}><ArrowLeft />返回面试列表</button>
          {session.grantId && <button className="outline-btn" disabled={disabled && !started}
            onClick={ui.pause}><Pause />暂停面试</button>}
        </div>
        <h3 className="mt-2">{session.topic}</h3>
        <small>{session.project} · {session.service}</small>
      </div>
      {session.unusedDirection && <small>提问已结束，最后一次调整未应用。</small>}
      {session.paused && <Access {...access} {...controls} />}
      {session.phase === 'ended' && <strong>已结束 · 仅供回看</strong>}
      {asking ? <Questions session={session} {...controls} dirty={setTyping} />
        : <InterviewReport session={session} {...controls} modified={modified} dirty={setModified} />}
      {confirm ? <div className="project-note grid gap-2">
        <p>{confirm === 'delete' ? '确定删除本机问答、工具记录、复盘、面试草稿和来源链接？已入库的卡片和学习记录会保留。'
          : confirm === 'end' ? '结束后只可回看，将放弃所有待审草稿。已入库的卡片会保留。'
          : '还有未提交的内容。返回列表后，这些修改会丢失。'}</p>
        <footer><button onClick={() => setConfirm(undefined)}>取消</button>
          <button className="danger" disabled={disabled} onClick={() => proceed(confirm)}>
            {confirm === 'delete' ? '确认删除面试' : confirm === 'end' ? '确认结束会话' : '放弃并返回'}
          </button></footer>
      </div> : <div className="row project-actions">
        <button disabled={disabled || modified || typing} onClick={() => setConfirm('delete')}>删除面试</button>
        {!asking && session.phase !== 'ended' && <button disabled={disabled || modified}
          onClick={() => setConfirm('end')}>结束会话</button>}
      </div>}
    </>}
  </div>
}
