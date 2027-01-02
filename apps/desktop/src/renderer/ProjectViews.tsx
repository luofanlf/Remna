import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Folder, FolderGit2, FolderOpen, Layers, MessageCircle, Plus } from 'lucide-react'
import type { InterviewProject, InterviewQuery, InterviewSummary, SaveInterviewProject } from '../shared/interview'
import type { WorkspaceSelection } from '../shared/library'
import type { SessionRow } from './interview-tree'
import { useView } from './store'

export type Destination =
  | { view: 'new' | 'cards' }
  | { view: 'home' | 'settings' | 'start'; id: string }
  | { view: 'session'; id: string; query: InterviewQuery }

type Navigate = (target: Destination) => void
interface Views {
  disabled: boolean
  go: Navigate
}

function openSession(go: Navigate, row: SessionRow) {
  go({ view: 'session', id: row.latest.projectId, query: { sessionId: row.id, interviewId: row.latest.interviewId } })
}

export function ProjectSidebar({ projects, project, tree, session, disabled, go }: Views & {
  projects: InterviewProject[]
  project?: InterviewProject
  tree: Map<string, Map<string, SessionRow>>
  session?: InterviewSummary
}) {
  const sessionId = session?.sessionId
  const [expanded, setExpanded] = useState<string[]>([])
  useEffect(() => {
    if (project) setExpanded(ids => ids.includes(project.id) ? ids : [...ids, project.id])
  }, [project?.id, sessionId])

  return <>
    <button className="create-ai" disabled={disabled} onClick={() =>
      go(project ? { view: 'start', id: project.id } : { view: 'new' })}>
      <Plus />{project ? '新建会话' : '新建项目'}
    </button>
    <nav className="project-tree" aria-label="面试项目">
      <div className="row section-label">面试项目
        <button aria-label="新建面试项目" title="新建面试项目" disabled={disabled} onClick={() => go({ view: 'new' })}><Plus /></button>
      </div>
      {projects.map(({ name, id, workspaceName, sessionCount }) => {
        const open = expanded.includes(id)
        const sessions = tree.get(id)
        const Icon = workspaceName ? FolderGit2 : Folder
        return <div key={id}>
          <div className="project-branch" data-active={id === project?.id && !sessionId}>
            <button aria-expanded={open} aria-label={(open ? '收起' : '展开') + name} onClick={() =>
              setExpanded(open ? expanded.filter(item => item !== id) : [...expanded, id])}>
              {open ? <ChevronDown /> : <ChevronRight />}
            </button>
            <button className="project-name" title={name} disabled={disabled} onClick={() => go({ view: 'home', id })}>
              <Icon /><span className="truncate">{name}</span>
            </button>
            <button disabled={disabled} aria-label={'在' + name + '新建会话'} title="新建会话" onClick={() => go({ view: 'start', id })}>
              {open ? <Plus /> : sessionCount}
            </button>
          </div>
          {open && sessions && <div className="session-tree">
            {[...sessions.values()].map(row => <button key={row.id} title={row.title} aria-pressed={sessionId === row.id}
              disabled={disabled} onClick={() => openSession(go, row)}>
              <MessageCircle /><span className="truncate">{row.title}</span>
              {session?.sessionId === row.id && !session.paused && ['next', 'answer'].includes(session.phase) && <span className="live-dot" />}
            </button>)}
          </div>}
        </div>
      })}
    </nav>
  </>
}

const phases = { next: '待出题', answer: '待回答', review: '问答记录', reported: '已复盘', ended: '已结束' }

export function Overview({ project, sessions, go, disabled }: Views & {
  project: InterviewProject
  sessions: SessionRow[]
}) {
  const { name, id, workspaceName, sourceDeckId } = project
  const source = useView(state => state.library.decks.find(deck => deck.id === sourceDeckId))
  const settings = () => go({ view: 'settings', id })
  return <>
    <div className="project-title">
      <h1 className="grow">{name}</h1>
      <button className="primary shrink-0" disabled={disabled} onClick={() => go({ view: 'start', id })}><Plus />新建会话</button>
    </div>
    {!sessions.length ? <p className="quiet">还没有会话</p>
      : <div className="session-list" role="group" aria-label={`项目会话，共 ${sessions.length} 个`}>
        {sessions.map(row => <button key={row.id} disabled={disabled} onClick={() => openSession(go, row)}>
          <span className="min-w-0 grow"><strong className="block truncate">{row.title}</strong>
            <small>{row.latest.imported ? '导入问答' : row.rounds.length + ' 场面试'}</small></span>
          <small>{new Date(row.latest.createdAt).toLocaleDateString()}</small>
          <span className="session-status">{phases[row.latest.phase]}</span>
          <ChevronRight />
        </button>)}
      </div>}
    <details key={id} open={!sessions.length}>
      <summary>出题来源</summary>
      <div className="project-sources">
        <div><FolderGit2 /><div className="grow">本地代码仓库
          <small className="block">{workspaceName ? workspaceName + ' · 只读' : '尚未关联'}</small>
        </div><button disabled={disabled} onClick={settings}>{workspaceName ? '更换' : '关联'}</button></div>
        <div><Layers /><div className="grow">卡片分类
          <small className="block">{source ? source.name + ' · ' + source.total + ' 张' : sourceDeckId ? '原分类已删除' : '尚未关联'}</small>
        </div><button disabled={disabled} onClick={settings}>{source ? '更换' : '关联'}</button></div>
      </div>
    </details>
  </>
}

export interface Directory {
  workspace?: WorkspaceSelection
  pick: () => Promise<void>
  release: () => Promise<void>
}

export function ProjectSettings({ project, directory, disabled, save, cancel, remove, dirty }: {
  project?: InterviewProject
  directory: Directory
  disabled: boolean
  save: (input: SaveInterviewProject) => void
  cancel?: () => void
  remove: (project: InterviewProject) => void
  dirty: (changed: boolean) => void
}) {
  const decks = useView(state => state.library.decks)
  const [name, setName] = useState(project?.name ?? '')
  const [source, setSource] = useState(project?.sourceDeckId ?? '')
  const [unlink, setUnlink] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const { workspace, pick, release } = directory
  const folder = workspace?.name ?? (!unlink && project?.workspaceName)
  const missing = !!source && !decks.some(deck => deck.id === source)
  const changed = name !== (project?.name ?? '') || source !== (project?.sourceDeckId ?? '') || !!workspace ||
    (unlink && !!project?.workspaceName)
  useEffect(() => {
    dirty(changed)
    return () => dirty(false)
  }, [changed, dirty])

  function submit() {
    save({
      name: name.trim(),
      sourceDeckId: source || null,
      ...(project && { id: project.id, expectedRevision: project.revision }),
      ...(workspace ? { workspaceId: workspace.id } : unlink ? { workspaceId: null } : {})
    })
  }
  return <>
    <div><h1>{project ? '项目设置' : '新建面试项目'}</h1>
      <small>{project ? '关联变更仅用于新会话。已有会话沿用创建时的出题来源。' : '为同一主题建立多个会话。仅导入已有问答时可不关联来源。'}</small>
    </div>
    <fieldset className="grid gap-5" disabled={disabled || deleting}>
      <label>项目名称<input value={name} onChange={event => setName(event.target.value)}
        maxLength={80} placeholder="例如，后端面试" /></label>
      <div className="grid gap-2">
        <span className="source-heading"><FolderGit2 />本地代码仓库</span>
        <div className="row project-note">
          <span>{folder ? '只读目录 · ' + folder : '尚未关联'}</span>
          {folder ? <button className="outline-btn shrink-0" onClick={async () => {
            if (workspace) await release()
            setUnlink(true)
          }}>解除关联</button>
            : <button className="outline-btn shrink-0" onClick={pick}><FolderOpen />选择文件夹</button>}
        </div>
        <small>只保存目录标识。开始或恢复面试前需确认只读范围。</small>
      </div>
      <label>
        <span className="source-heading"><Layers />卡片分类</span>
        <select aria-label="关联卡片分类" value={source} onChange={event => setSource(event.target.value)}>
          <option value="">不关联卡片分类</option>
          {missing && <option disabled value={source}>原分类已删除，请重新选择</option>}
          {decks.map(deck => <option key={deck.id} value={deck.id}>{deck.name}</option>)}
        </select>
        <small>仅参考分类内的卡片出题。复盘生成的草稿需确认后才会加入卡库。</small>
      </label>
      <footer>
        {project && !project.sessionCount && <button className="danger" onClick={() => setDeleting(true)}>删除项目</button>}
        {cancel && <button onClick={cancel}>取消</button>}
        <button className="primary" disabled={!name.trim() || missing || (project && !changed)} onClick={submit}>
          {project ? '保存关联' : '创建项目'}
        </button>
      </footer>
    </fieldset>
    {deleting && project && <div role="alert" className="row setup-note">
      <p>确认删除空项目「{project.name}」？</p>
      <button onClick={() => setDeleting(false)}>取消</button>
      <button disabled={disabled} onClick={() => remove(project)}>确认删除项目</button>
    </div>}
  </>
}
