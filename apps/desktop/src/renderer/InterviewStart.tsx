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
      placeholder="例如，练习讲清楚项目怎样从中断的位置继续制卡" /></label>
    <div>
      <div className="row items-end">
        <label className="grow min-w-0">目标分类<select value={deckId} onChange={event => setPreferred(event.target.value)}>
          <option value="">暂不指定</option>
          {decks.map(deck => <option key={deck.id} value={deck.id}>{deck.name}</option>)}
        </select></label>
        <button className="outline-btn shrink-0" onClick={() => setCreating(true)}>新建分类</button>
      </div>
      <small>仅用于草稿入库，不会授予读取权限。也可在审核时选择。</small>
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
      {again ? <div className="project-note">
        <strong>在此会话再练一场</strong>
        <p>沿用本会话的出题来源和模型服务，从第 1 题重新开始。旧问答和待审草稿保留，出题前可选择是否参考已复盘的考点。</p>
      </div> : session ? <div className="project-note">
        <strong>已暂停</strong>
        <p>仅回看无需授权。{session.imported ? '继续复盘或制卡前，请核对文本服务。'
          : '恢复将沿用会话创建时的来源。' + (workspaceName ? '请重新选择「' + workspaceName + '」原目录。' : '')}</p>
        <small>上次服务 · {session.service}</small>
        {!!session.turns.at(-1)?.direction && <p>上次方向 · {session.turns.at(-1)?.direction}</p>}
      </div> : <div>
        <div className="row">
          <h1>新建会话</h1>
          <button className="outline-btn" onClick={() => setImporting(true)}>导入已有问答</button>
        </div>
        <small>首场主题将作为会话名称。新会话不带入旧问答或考点，同一会话可练习多场。</small>
      </div>}
      {!resume && fields}
      {!again && !session?.imported && <div>
        <div className="row">
          <h3>出题来源</h3>
          {!session && <button className="text-accent" onClick={() => go({ view: 'settings', id: project.id })}>调整关联</button>}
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
        {noSource && <small>请先关联本地代码仓库或卡片分类，也可以直接导入已有问答。</small>}
      </div>}
      {again ? <footer>
        <button onClick={cancelAgain}>取消</button>
        <button className="primary" onClick={authorize} disabled={blocked || !session?.grantId || !topic.trim()}>
          确认新场次
        </button>
      </footer> : ready ? <>
        <div className="project-note">
          <p>接收服务 · {endpoint.model} · {endpoint.base}</p>
          {session?.imported ? <small>确认后仅允许复盘和制卡使用本场问答及参考资料。不会读取项目目录或卡片。</small>
            : <small>{session ? '确认恢复即同意此服务接收本场历史。' : '每场最多 10 题，含追问。'}
              确认后助手可将{workspaceName && '只读目录内的文件名与代码片段、'}{sourceDeckId && '关联分类中的卡片正背面、'}
              面试主题和已提交的回答发送至该服务，调用可能计费。</small>}
        </div>
        <button className="primary" onClick={authorize} disabled={blocked || (!session && !topic.trim())}>
          {session?.imported ? '确认恢复问答' : session ? '确认恢复面试' : '确认开始面试'}
        </button>
      </> : <div className="row setup-note">
        <small>请先配置用于面试的文本模型。</small>
        <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
      </div>}
      {!session && <button className="quiet" onClick={() => go({ view: 'home', id: project.id })}>取消</button>}
    </fieldset>
    {dialog}
  </>
}
