import { useEffect, useState } from 'react'
import { FolderGit2, FolderOpen, Layers } from 'lucide-react'
import type { InterviewProject } from '../shared/interview'
import { useView } from './store'
import { DeckDialog } from './DeckDialog'
import { InterviewImport } from './InterviewImport'
import type { Destination, Directory } from './ProjectViews'
import type { InterviewController } from './useInterview'

export interface Consent {
  endpoint?: { base: string; model: string }
  project: InterviewProject
  directory: Directory
  go: (target: Destination) => void
}

export interface Controls {
  ui: InterviewController
  disabled: boolean
}

export function Access({ project, directory, go, endpoint, ui, disabled, cancelAgain, onDirty }: Consent & Controls & {
  cancelAgain?: () => void
  onDirty?: (value: boolean) => void
}) {
  const { session } = ui
  const again = !!cancelAgain
  const resume = !!session && !again
  const decks = useView(state => state.library.decks)
  const [topic, setTopic] = useState('')
  const [preferred, setPreferred] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  const previous = decks.find(deck => deck.id === session?.deckId)?.id
  const deckId = preferred ?? previous ?? ''
  const ready = !!endpoint?.base && !!endpoint.model
  const service = ready ? endpoint.model + ' · ' + endpoint.base : ''
  const { workspaceName, sourceDeckId } = session ?? project
  const source = decks.find(deck => deck.id === sourceDeckId)
  const { workspace, pick, release } = directory
  const missing = !!sourceDeckId && !source
  const noSource = !session?.imported && !workspaceName && !sourceDeckId
  // An existing question or answer can still be submitted or reviewed.
  const empty = !workspaceName && source?.total === 0 &&
    (!resume || (session.phase === 'next' && !session.turns.length))
  const blocked = missing || noSource || empty || (!again && !!workspaceName && !workspace)
  const version = { projectId: project.id, projectRevision: project.revision }

  useEffect(() => {
    if (!onDirty || importing) return
    onDirty(!!topic.trim() || !!preferred)
    return () => onDirty(false)
  }, [topic, preferred, importing, onDirty])

  function authorize() {
    if (blocked) return
    if (again) {
      if (session?.grantId) void ui.command({ action: 'again', grantId: session.grantId,
        newInterviewId: crypto.randomUUID(), topic, deckId })
      return
    }
    if (!ready) return
    if (session?.imported) {
      void ui.command({ action: 'resumeImport', ...endpoint })
      return
    }
    const consent = { ...endpoint, ...(workspaceName && workspace && { workspaceId: workspace.id }) }
    if (session) void ui.command({ action: 'resume', ...consent, sourceDeckId })
    else void ui.command({ action: 'create', ...version, ...consent, topic, deckId }, true)
  }

  const fields = <>
    <label>面试主题<textarea maxLength={500} rows={2} value={topic} onChange={event => setTopic(event.target.value)}
      placeholder="例如，Redis 持久化" /></label>
    <div className="row items-end">
      <label className="grow min-w-0">制卡目标分类<select value={deckId} onChange={event => setPreferred(event.target.value)}>
        <option value="">审核时选择</option>
        {decks.map(deck => <option key={deck.id} value={deck.id}>{deck.name}</option>)}
      </select></label>
      <button className="outline-btn shrink-0" onClick={() => setCreating(true)}>新建分类</button>
    </div>
  </>
  const dialog = creating && <DeckDialog close={() => setCreating(false)} onCreated={setPreferred} />
  if (!session && importing && onDirty) return <>
    <InterviewImport ui={ui} endpoint={endpoint} workspace={workspace} disabled={disabled} topic={topic} deckId={deckId}
      project={project} dirty={onDirty} back={() => setImporting(false)}>{fields}</InterviewImport>
    {dialog}
  </>
  return <>
    <fieldset disabled={disabled} className="grid gap-4">
      {again ? <h3>在此会话再练一场</h3> : session ? <div className="project-note">
        <strong>已暂停</strong>
        {workspaceName && !workspace && <p>请重新选择「{workspaceName}」原目录。</p>}
        {!!session.turns.at(-1)?.direction && <p>上次方向 · {session.turns.at(-1)?.direction}</p>}
      </div> : <div className="row">
        <h1>新建会话</h1>
        <button className="outline-btn" onClick={() => setImporting(true)}>导入已有问答</button>
      </div>}
      {!resume && fields}
      {!again && !session?.imported && <div>
        <div className="row">
          <h3>出题来源</h3>
          {!session && <button onClick={() => go({ view: 'settings', id: project.id })}>调整关联</button>}
        </div>
        <div className="project-sources">
          {workspaceName && <div><FolderGit2 />
            <span className="grow">只读目录 · {workspace?.name ?? workspaceName}</span>
            {workspace ? <button onClick={release}>解除关联</button> : <button onClick={pick}><FolderOpen />选择文件夹</button>}
          </div>}
          {sourceDeckId && <div><Layers />{source ? '卡片分类 · ' + source.name + ' · ' + source.total + ' 张' : '原分类已删除'}</div>}
        </div>
        {missing && <small role="alert">{resume ? '原分类已删除，仅可回看本机记录。' : '请先在项目设置更换或解除原分类。'}</small>}
        {!session && empty && <small role="alert">该分类尚无卡片，请先添加卡片或关联本地代码仓库。</small>}
        {noSource && <p>请关联代码仓库或卡片分类，或导入已有问答。</p>}
      </div>}
      {again ? <footer>
        <button onClick={cancelAgain}>取消</button>
        <button className="primary" onClick={authorize} disabled={blocked || !session?.grantId || !topic.trim()}>
          确认新场次
        </button>
      </footer> : <>
        {ready && !noSource && !missing && !empty && <div className="project-note">
          {session && session.service !== service && <p>上次服务 · {session.service}</p>}
          <strong>{service}</strong>
          <p>{session?.imported ? '复盘和制卡只发送本场问答及参考资料。'
            : <>确认后可发送{workspaceName && '只读目录内的文件名和代码片段、'}{sourceDeckId && '关联分类的卡片正背面、'}
              {session && '本场历史、'}面试主题和回答。</>}调用可能计费。</p>
        </div>}
        <footer>
          {!session && <button className="quiet mr-auto" onClick={() => go({ view: 'home', id: project.id })}>取消</button>}
          {ready ? <button className="primary" onClick={authorize} disabled={blocked || (!session && !topic.trim())}>
            {session?.imported ? '确认恢复问答' : session ? '确认恢复面试' : '确认开始面试'}
          </button> : <button className="primary" onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>}
        </footer>
      </>}
    </fieldset>
    {dialog}
  </>
}
