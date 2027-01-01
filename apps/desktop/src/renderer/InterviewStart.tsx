import { useEffect, useState, type ReactNode } from 'react'
import { ChevronRight, History } from 'lucide-react'
import type { WorkspaceSelection } from '../shared/library'
import type { InterviewSummary } from '../shared/interview'
import { useView } from './store'
import { DeckDialog } from './DeckDialog'
import { InterviewImport } from './InterviewImport'
import type { InterviewController } from './useInterview'

export interface Consent {
  endpoint?: { base: string; model: string }
  workspace?: WorkspaceSelection
  picker: ReactNode
}

export interface Controls {
  ui: InterviewController
  disabled: boolean
}

export function Access({ workspace, endpoint, picker, ui, disabled, cancelAgain, onDirty }: Consent & Controls & {
  cancelAgain?: () => void
  onDirty?: (value: boolean) => void
}) {
  const { session } = ui
  const again = !!cancelAgain
  const resume = !!session && !again
  const decks = useView(state => state.library.decks)
  const active = useView(state => state.deckId)
  const [topic, setTopic] = useState('')
  const [preferred, setPreferred] = useState('')
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  const previous = decks.find(deck => deck.id === session?.deckId)?.id
  const deckId = preferred || previous || active || decks[0]?.id || ''
  const ready = !!endpoint?.base && !!endpoint.model

  function authorize() {
    if (again) {
      if (session?.grantId) void ui.command({ action: 'again', grantId: session.grantId,
        newInterviewId: crypto.randomUUID(), topic, deckId })
      return
    }
    if (!ready) return
    if (session?.imported) {
      void ui.command({ action: 'resumeImport', base: endpoint.base, model: endpoint.model })
      return
    }
    if (!workspace) return
    const consent = { workspaceId: workspace.id, base: endpoint.base, model: endpoint.model }
    if (session) void ui.command({ action: 'resume', ...consent })
    else void ui.command({ action: 'create', ...consent, topic, deckId }, true)
  }

  const fields = <>
    <label>面试主题<textarea maxLength={500} rows={2} value={topic} onChange={event => setTopic(event.target.value)}
      placeholder="例如，练习讲清楚项目怎样从中断的位置继续制卡" /></label>
    <div className="row items-end">
      <label className="grow min-w-0">目标分类<select value={deckId} onChange={event => setPreferred(event.target.value)}>
        {!decks.length && <option value="">请先新建分类</option>}
        {decks.map(deck => <option key={deck.id} value={deck.id}>{deck.name}</option>)}
      </select></label>
      <button className="outline-btn shrink-0" onClick={() => setCreating(true)}>新建分类</button>
    </div>
  </>
  const dialog = creating && <DeckDialog close={() => { setCreating(false); setPreferred('') }} />
  if (!session && importing && onDirty) return <>
    <InterviewImport ui={ui} endpoint={endpoint} workspace={workspace} disabled={disabled} topic={topic} deckId={deckId}
      dirty={onDirty} back={() => setImporting(false)}>{fields}</InterviewImport>
    {dialog}
  </>
  return <>
    <fieldset disabled={disabled} className="grid gap-3">
      {again ? <div className="project-note">
        <strong>在此会话再练一场</strong>
        <p>沿用当前项目和模型服务，从第 1 题重新开始。旧问答和待审草稿保留，出题前可选择是否参考已复盘的考点。</p>
      </div> : session ? <div className="project-note">
        <strong>已暂停</strong>
        <p>{session.imported ? '仅回看无需授权。继续复盘或制卡前，请核对文本服务。'
          : '仅回看无需授权。继续前请重新选择「' + session.project + '」原目录。'}</p>
        <small>上次服务 · {session.service}</small>
        {!!session.turns.at(-1)?.direction && <p>上次方向 · {session.turns.at(-1)?.direction}</p>}
      </div> : <div>
        <div className="row">
          <h3>新建会话</h3>
          <button className="outline-btn" onClick={() => setImporting(true)}>导入已有问答</button>
        </div>
        <small>从空白开始，不带入同一项目的旧问答或考点。要接着练，请打开下方的本机记录。</small>
      </div>}
      {!again && !session?.imported && picker}
      {!resume && fields}
      {again ? <footer>
        <button onClick={cancelAgain}>取消</button>
        <button className="primary" onClick={authorize} disabled={!session?.grantId || !topic.trim() || !deckId}>
          确认新场次
        </button>
      </footer> : ready ? <>
        <div className="project-note">
          <p>接收服务 · {endpoint.model} · {endpoint.base}</p>
          {session?.imported ? <small>确认后仅允许复盘和制卡使用本场问答及参考资料。不会读取项目目录。
            {workspace && '确认后将解除与「' + workspace.name + '」的关联。'}</small>
            : <small>{session ? '确认恢复即同意此服务接收本场历史。' : '每场最多 10 题，含追问。'}
              确认后助手可只读所选目录，将文件名、代码片段、面试主题和已提交的回答发送至该服务，调用可能计费。</small>}
        </div>
        <button className="primary" onClick={authorize}
          disabled={(!session?.imported && !workspace) || (!session && (!topic.trim() || !deckId))}>
          {session?.imported ? '确认恢复问答' : session ? '确认恢复面试' : '确认开始面试'}
        </button>
      </> : <div className="row setup-note">
        <small>请先配置用于面试的文本模型。</small>
        <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
      </div>}
    </fieldset>
    {dialog}
    {!session && <HistoryList ui={ui} disabled={disabled} />}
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
  const groups = new Map<string, InterviewSummary[]>()
  for (const record of records) {
    const group = groups.get(record.sessionId) ?? []
    group.push(record)
    groups.set(record.sessionId, group)
  }
  return <div className="project-history">
    <h3><History size={15} /> 本机面试记录</h3>
    {[...groups].map(([sessionId, rows]) => <section key={sessionId}>
      <small className="block truncate">{rows[0].project} · 会话记录</small>
      {rows.map(record => <button key={record.interviewId} disabled={disabled}
        onClick={() => ui.open({ sessionId, interviewId: record.interviewId })}>
        <span className="truncate">第 {record.number} 场 · {record.topic}<small className="block truncate">
          {new Date(record.createdAt).toLocaleString()}
        </small></span>
        <small className="ml-auto shrink-0">{phases[record.phase]}</small>
        <ChevronRight />
      </button>)}
    </section>)}
    {error && <button onClick={() => setRetry(value => value + 1)}>读取失败，重新加载记录</button>}
    <footer>
      {page > 0 && <button onClick={() => setPage(page - 1)}>上一页</button>}
      {records.length === 20 && <button onClick={() => setPage(page + 1)}>下一页</button>}
    </footer>
  </div>
}
