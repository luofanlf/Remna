import { useEffect, useState } from 'react'
import { ArrowLeft, ClipboardCheck, FolderGit2, Layers, LoaderCircle, MessagesSquare, Sparkles } from 'lucide-react'
import { Access, type Consent, type Controls } from './InterviewStart'
import type { Interview, InterviewSummary, Turn } from '../shared/interview'
import { useView } from './store'
import { DirectionEditor } from './DirectionEditor'
import { InterviewReport } from './InterviewReport'
import { VoiceInput } from './VoiceInput'
import './interview.css'

interface Props extends Consent, Controls {
  rounds: InterviewSummary[]
  onDirty: (dirty: boolean) => void
}

interface SessionProps extends Controls {
  session: Interview
  dirty: (value: boolean) => void
}

// This form is mounted only while waiting for an explicit request. A new
// preview, pause or submission discards both choices, even on a failed run.
function NextQuestion({ session, ui, disabled, canAsk }: Controls & { session: Interview; canAsk: boolean }) {
  const { sources, fingerprint, canSummarize } = session.context
  const [include, setInclude] = useState(false)
  const [summarize, setSummarize] = useState(false)
  function ask() {
    if (include) void ui.run({ action: 'next', history: { fingerprint, summarize: canSummarize && summarize } })
    else void ui.run({ action: 'next' })
  }
  return <>
    {canAsk && !!sources.length && <fieldset disabled={disabled} className="project-note grid gap-2">
      <label className="project-point">
        <input type="checkbox" checked={include} onChange={event => {
          setInclude(event.target.checked)
          setSummarize(false)
        }} />
        <span>本题带入已复盘场次的考点
          <small className="block">不勾选时只使用本场和项目资料。旧场原答、评价与代码不会随考点发送。</small>
        </span>
      </label>
      <details>
        <summary>查看可参考的 {sources.length} 场考点</summary>
        <div className="project-context">
          {sources.map(source => <p key={source.interviewId}>
            第 {source.number} 场 · 复盘第 {source.version} 版 · {source.focus.join('、')}
          </p>)}
        </div>
      </details>
      {include && <small>仅向 {session.service} 发送上述范围内的考点，空间不足时会减少带入内容。</small>}
      {include && canSummarize && <label className="project-point">
        <input type="checkbox" checked={summarize} onChange={event => setSummarize(event.target.checked)} />
        <span>允许额外调用一次模型精简考点
          <small className="block">可能产生额外费用。跳过时只在本机整理，仍可继续提问。</small>
        </span>
      </label>}
    </fieldset>}
    <footer>
      <button className="quiet mr-auto" disabled={disabled} onClick={() => ui.command({ action: 'stop' })}>结束提问</button>
      <button className="primary" disabled={disabled || !canAsk} onClick={ask}>
        {session.turns.length ? '继续提问' : '请求首题'}
      </button>
    </footer>
  </>
}

function InterviewVoice({ setBusy, append }: {
  setBusy: (busy: boolean) => void
  append: (text: string) => void
}) {
  const settings = useView(state => state.settingsOpen)
  const [service, setService] = useState<string>()
  useEffect(() => {
    if (settings) {
      setService(undefined)
      return
    }
    let active = true
    void window.remna.settings('speech').then(({ base, model }) => {
      if (active) setService(base && model ? model + ' · ' + base : '')
    }).catch(() => { if (active) setService('') })
    return () => { active = false }
  }, [settings])
  if (settings || service === undefined) return null
  if (!service) return <div className="row setup-note">
    <small>可以直接打字，也可配置语音输入。</small>
    <button onClick={() => useView.setState({ settingsOpen: 'speech' })}>配置语音服务</button>
  </div>
  return <div>
    <VoiceInput disabled={false} explicitUpload setBusy={setBusy} append={append} />
    <small>转写时录音将发给 {service}。每次最多 5 分钟，文字可编辑，提交后才记入面试。</small>
  </div>
}

function Conversation({ turns }: { turns: Turn[] }) {
  return <div className="interview-thread">
    {turns.map((turn, index) => <section key={turn.turnId}>
      <div className="interview-message">
        <span className="interviewer"><Sparkles size={16} /></span>
        <div>
          <div className="toolbar"><strong>AI 面试官</strong>
            <small>第 {index + 1} 题{turn.parentTurnId && ' · 追问'}{turn.direction && ' · ' + turn.direction}</small>
          </div>
          <p>{turn.question}</p>
        </div>
      </div>
      {turn.answer && <p className="interview-bubble">{turn.answer}</p>}
      {turn.skipped && <small className="block text-right">已跳过</small>}
    </section>)}
  </div>
}

function Questions({ session, disabled, ui, dirty, canAsk }: SessionProps & { canAsk: boolean }) {
  const [answer, setAnswer] = useState('')
  const [recording, setRecording] = useState(false)
  const [editingDirection, setEditingDirection] = useState(false)
  const [discard, setDiscard] = useState<'skip' | 'stop'>()
  const { turns, remaining, grantId, sessionId, interviewId, phase } = session
  const last = turns.at(-1)
  const current = phase === 'answer' ? last : undefined
  useEffect(() => {
    setAnswer('')
    setDiscard(undefined)
  }, [current?.turnId])
  useEffect(() => { dirty(recording || editingDirection || !!answer.trim()) }, [answer, recording, editingDirection, dirty])
  const overLimit = answer.length > 4000
  const canSubmit = !!answer.trim() && !overLimit && !recording && !disabled
  const focuses = [...new Set(turns.map(turn => turn.focus))]

  function skipOrStop(action: 'skip' | 'stop') {
    if (answer.trim() && action !== discard) return setDiscard(action)
    if (action === 'skip' && current) void ui.command({ action, turnId: current.turnId }, canAsk)
    else void ui.command({ action: 'stop' })
  }

  return <>
    <div className="grid gap-1">
      <div className="row"><small>已问 {turns.length} 题 · 还可问 {remaining} 题</small>
        <progress aria-label="提问进度" value={turns.length} max={turns.length + remaining} /></div>
      {!!focuses.length && <small>已问考点 · {focuses.join('、')}</small>}
      {session.truncated && <small>本次仅使用{session.contextStart ? '第 ' + session.contextStart + ' 题起的' : '部分'}上下文，完整记录保留在本机。</small>}
    </div>
    {!!turns.length && <Conversation turns={turns} />}
    {current && <div className={grantId ? 'interview-answer grid gap-2' : ''}>
      {!grantId && answer && <div className="project-note">
        <small>尚未提交，仅在本窗口保留</small>
        <p>{answer}</p>
      </div>}
      {grantId && <textarea aria-label="面试回答" rows={4} maxLength={overLimit ? undefined : 4000}
        value={answer} placeholder="用自己的话解释，尽量结合具体实现…" disabled={disabled}
        onChange={event => {
          setAnswer(event.target.value)
          setDiscard(undefined)
        }} />}
      {overLimit && <small role="alert">当前 {answer.length} 字，请精简至 4000 字以内再提交。</small>}
      {grantId && !discard && !disabled &&
        <InterviewVoice key={[sessionId, interviewId, current.turnId, grantId].join('/')} setBusy={setRecording}
          append={text => setAnswer(previous => previous ? previous + ' ' + text : text)} />}
    </div>}
    {grantId && canAsk && !!remaining && <DirectionEditor key={grantId} sessionId={sessionId} interviewId={interviewId} grantId={grantId}
      onEditing={setEditingDirection} completed={session.revision} started={ui.started} prepared={ui.pending === 'next' && ui.progress?.completed === 1} />}
    {grantId && !ui.pending && <>
      {!current ? <NextQuestion key={session.context.fingerprint} ui={ui} disabled={disabled} session={session} canAsk={canAsk} />
        : discard ? <div className="row setup-note">
        <small>当前回答尚未提交，确定要放弃吗？</small>
        <button onClick={() => setDiscard(undefined)}>继续编辑</button>
        <button disabled={disabled} onClick={() => skipOrStop(discard)}>{discard === 'skip' ? '放弃并跳过' : '放弃并结束提问'}</button>
      </div> : <footer>
        <button className="quiet mr-auto" disabled={disabled || recording} onClick={() => skipOrStop('stop')}>结束提问</button>
        <button disabled={disabled || recording} onClick={() => skipOrStop('skip')}>跳过这题</button>
        <button disabled={!canSubmit} className={remaining && canAsk ? 'outline-btn' : 'primary'}
          onClick={() => ui.command({ action: 'answer', turnId: current.turnId, text: answer, finish: true })}>提交并结束</button>
        {!!remaining && <button className="primary" disabled={!canSubmit || !canAsk}
          onClick={() => ui.command({ action: 'answer', turnId: current.turnId, text: answer, finish: false }, true)}>提交并继续</button>}
      </footer>}
    </>}
  </>
}

const running = { next: '正在出题', review: '正在复盘', cards: '正在生成草稿', loading: '读取本机记录', saving: '保存中' }

const confirmations = {
  end: '确认结束会话', delete: '确认删除会话', clearSummaries: '确认清除摘要'
}
type Confirmation = keyof typeof confirmations

function InterviewView({ session, ui, disabled, dirty, rounds, ...access }: SessionProps & Consent & {
  rounds: InterviewSummary[]
}) {
  const [confirm, setConfirm] = useState<Confirmation>()
  const [modified, setModified] = useState(false)
  const [again, setAgain] = useState(false)
  const [tab, setTab] = useState<'interview' | 'review' | 'cards'>()
  const { sessionInfo, phase, grantId, sessionId, projectId } = session
  const source = useView(state => state.library.decks.find(deck => deck.id === session.sourceDeckId))
  const empty = !session.workspaceName && source?.total === 0
  const asking = phase === 'answer' || phase === 'next'
  const stage = asking ? 'interview' : tab ?? 'review'
  const ended = phase === 'ended'
  const canEnd = !sessionInfo.asking && !ended
  const controls = { ui, disabled: disabled || !!confirm }
  const affected = '本会话共 ' + sessionInfo.count + ' 场面试，待审草稿 ' + sessionInfo.pending + ' 张。'
  useEffect(() => {
    dirty(modified || again)
    return () => dirty(false)
  }, [modified, again, dirty])
  useEffect(() => {
    if (!asking) setModified(false)
  }, [asking])

  const totalPending = session.batches.reduce((total, item) => total + item.pending, 0)
  const locked = controls.disabled || modified || again
  return <>
    <div className="interview-stages">
      <div className="toolbar" role="group" aria-label="会话流程">
        <button disabled={locked} aria-pressed={stage === 'interview'} onClick={() => { if (!asking) setTab('interview') }}>
          <MessagesSquare />面试
        </button>
        <button disabled={locked || asking} aria-pressed={stage === 'review'} onClick={() => setTab('review')}>
          <ClipboardCheck />复盘
        </button>
        <button disabled={locked || !session.batch} aria-pressed={stage === 'cards'} onClick={() => setTab('cards')}>
          <Layers />制卡{!!totalPending && ' ' + totalPending}
        </button>
      </div>
      {rounds.length > 1 ? <select aria-label="切换场次" disabled={controls.disabled}
        value={session.interviewId} onChange={event =>
          access.go({ view: 'session', id: projectId, query: { sessionId, interviewId: event.target.value } })}>
        {rounds.map(round => <option key={round.interviewId} value={round.interviewId}>
          第 {round.number} 场 · {round.topic}
        </option>)}
      </select> : <small className="truncate">第 {session.number} 场 · {session.topic}</small>}
    </div>
    <div className="interview-scope">
      {session.workspaceName && <span><FolderGit2 />{session.workspaceName}</span>}
      {session.sourceDeckId && <span><Layers />{source?.name ?? '原分类已删除'}</span>}
      {session.imported && <span>导入问答</span>}
      <small className="truncate" title={session.service}>{session.service}</small>
    </div>
    {session.unusedDirection && <small>提问已结束，最后一次调整未应用。</small>}
    {!ended && empty && <small role="alert">关联分类已无卡片，无法继续出题。请在闪卡空间为该分类添加卡片。</small>}
    {session.paused && <Access {...access} {...controls} />}
    {ended && <strong>会话已结束 · 仅供回看</strong>}
    {canEnd && !session.imported && grantId && !again && <button className="outline-btn justify-self-start"
      disabled={locked || empty} onClick={() => setAgain(true)}>在此会话再练一场</button>}
    {!asking && sessionInfo.asking && !ended && <small>本会话还有一场正在提问，请切换到该场继续或结束提问。</small>}
    {again ? <div hidden={!grantId}>
      <Access {...access} {...controls} cancelAgain={() => setAgain(false)} />
    </div> : asking ? <Questions session={session} {...controls} dirty={setModified} canAsk={!empty} />
      : stage === 'interview' ? <>
        <Conversation turns={session.turns} />
        <footer><button disabled={locked} className="primary" onClick={() => setTab('review')}>查看复盘</button></footer>
      </> : <InterviewReport session={session} {...controls} drafts={stage === 'cards'}
        reviewDrafts={() => setTab('cards')} modified={modified} dirty={setModified} />}
    {confirm ? <div className="project-note grid gap-2" role="alert">
      <p>{confirm === 'delete' ? affected + '删除后将清除全部问答、工具记录、报告、摘要、草稿与来源链接。已入库的卡片和学习记录会保留。'
        : confirm === 'end' ? affected + '结束后全部场次只可回看，将放弃所有待审草稿。已入库的卡片会保留。'
        : '清除本会话的 ' + sessionInfo.summaries + ' 份摘要？原始问答、复盘和草稿不变。'}</p>
      <footer><button onClick={() => setConfirm(undefined)}>取消</button>
        <button className="danger" disabled={disabled} onClick={() => {
          setConfirm(undefined)
          void ui.command({ action: confirm })
        }}>{confirmations[confirm]}</button>
      </footer>
    </div> : !again && <div className="row project-actions">
      <button disabled={disabled} onClick={() => access.go({ view: 'home', id: projectId })}><ArrowLeft />返回面试列表</button>
      <button disabled={locked} onClick={() => setConfirm('delete')}>删除整个会话</button>
      {!ended && sessionInfo.summaries > 0 && <button disabled={locked} onClick={() => setConfirm('clearSummaries')}>清除摘要</button>}
      {canEnd && <button disabled={locked} onClick={() => setConfirm('end')}>结束整个会话</button>}
    </div>}
  </>
}

export function InterviewPanel({ onDirty, rounds, ui, disabled, ...access }: Props) {
  const { session, pending, started, progress } = ui
  const controls = { ui, disabled }
  return <>
    {pending && <div className="row setup-note">
      <span role="status" className="toolbar"><LoaderCircle size={16} />
        {pending === 'next' && progress?.completed === 0 ? '正在整理考点' : running[pending]}
        {pending !== 'next' && progress && ' ' + progress.completed + ' / ' + progress.total}
      </span>
      {started && <button onClick={ui.cancel}>停止生成</button>}
    </div>}
    {!session ? <Access {...access} {...controls} onDirty={onDirty} />
      : <InterviewView key={session.interviewId} rounds={rounds} session={session} {...controls} {...access} dirty={onDirty} />}
  </>
}
