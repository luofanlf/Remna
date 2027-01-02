import { ChevronLeft, ChevronRight, LayoutList, Pause, Settings, Settings2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { InterviewProject, SaveInterviewProject } from '../shared/interview'
import type { WorkspaceSelection } from '../shared/library'
import { useView } from './store'
import { useInterview } from './useInterview'
import { Sidebar, ToggleSidebar } from './Sidebar'
import { InterviewPanel } from './InterviewPanel'
import { interviewTree, type SessionRow } from './interview-tree'
import { Overview, ProjectSettings, ProjectSidebar, type Destination } from './ProjectViews'

function DiscardChanges({ stay, leave }: { stay: () => void; leave: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} onCancel={stay} aria-label="未保存的内容">
    <div className="import-pane">
      <h2>放弃未保存的内容？</h2>
      <p>离开会丢弃未提交的输入，并停止本次录音或转写。已保存的记录会保留。</p>
      <footer>
        <button className="danger" onClick={leave}>放弃并离开</button>
        <button className="primary" autoFocus onClick={stay}>继续编辑</button>
      </footer>
    </div>
  </dialog>
}

type View = 'home' | 'new' | 'settings' | 'start'
interface Index {
  projects: InterviewProject[]
  tree: Map<string, Map<string, SessionRow>>
}

export function InterviewSpace({ showCards }: { showCards: () => void }) {
  const backend = useView(state => state.backend)
  const collapsed = useView(state => state.collapsed)
  const settings = useView(state => state.settingsOpen)
  const [index, setIndex] = useState<Index>()
  const [retry, setRetry] = useState(0)
  const [page, setPage] = useState(0)
  const indexVersion = useRef(0)
  const [failed, setFailed] = useState(false)
  const [projectId, setProjectId] = useState<string>()
  const [view, setView] = useState<View>('home')
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState<Destination>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [endpoint, setEndpoint] = useState<{ base: string; model: string }>()
  const [workspace, setWorkspace] = useState<WorkspaceSelection>()
  const selected = useRef<WorkspaceSelection | undefined>(undefined)
  const content = useRef<HTMLElement>(null)
  const generation = useRef(0)
  const ui = useInterview(release)
  const { session } = ui
  const project = index?.projects.find(item => item.id === (session?.projectId ?? projectId)) ?? index?.projects[0]
  const sessions = project && index?.tree.get(project.id)
  const active = session && sessions?.get(session.sessionId)
  const disabled = busy || !!ui.pending || backend !== 'ready'
  const editing = view === 'new' || view === 'settings'
  const retryQuery = ui.recover ?? (session && {
    sessionId: session.sessionId, interviewId: session.interviewId,
    ...(session.batch && { batchId: session.batch.id })
  })

  useEffect(() => {
    if (backend !== 'ready') {
      selected.current = undefined
      setWorkspace(undefined)
      setBusy(false)
    }
    return () => {
      ++generation.current
      if (selected.current) void window.remna.releaseWorkspace(selected.current.id).catch(() => {})
    }
  }, [backend])

  useEffect(() => {
    if (settings || backend !== 'ready') return
    let current = true
    void window.remna.settings('text').then(({ base, model }) => {
      if (current) setEndpoint(URL.canParse(base) ? { base, model } : undefined)
    }).catch(() => { if (current) setEndpoint(undefined) })
    return () => { current = false }
  }, [settings, backend])

  useEffect(() => {
    if (backend !== 'ready') return
    // The tree changes when we enter/leave a round. Active question progress
    // comes from the current snapshot, so answering never reloads the archive.
    const version = ++indexVersion.current
    const current = () => version === indexVersion.current
    setFailed(false)
    void Promise.all([window.remna.interviewProjects(), interviewTree(window.remna.interviews, current)])
      .then(([projects, tree]) => {
        if (current() && tree) setIndex({ projects, tree })
      }).catch(() => { if (current()) setFailed(true) })
    return () => { ++indexVersion.current }
  }, [backend, retry, session?.interviewId])

  useEffect(() => {
    if (session) {
      setProjectId(session.projectId)
      setView('home')
    }
  }, [session?.interviewId])

  useEffect(() => {
    if (session?.phase === 'answer' && session.grantId && session.turns.length > 1) {
      content.current?.querySelector('.interview-thread > section:last-child')?.scrollIntoView({ block: 'start' })
    } else content.current?.scrollTo({ top: 0 })
  }, [page, project?.id, session?.interviewId, session?.phase, session?.grantId])

  async function release() {
    const previous = selected.current
    if (!previous) return
    await window.remna.releaseWorkspace(previous.id)
    if (previous === selected.current) {
      selected.current = undefined
      setWorkspace(undefined)
    }
  }

  async function local(action: (current: () => boolean) => Promise<void>) {
    const token = generation.current
    const current = () => generation.current === token
    setBusy(true)
    setError('')
    try { await action(current) }
    catch (err) {
      if (current()) setError(String(err).split('Error: ').pop() || '操作失败，请重试')
    } finally {
      if (current()) setBusy(false)
    }
  }

  const directory = {
    workspace,
    pick: () => local(async current => {
      const picked = await window.remna.selectWorkspace()
      if (!picked) return
      if (!current()) return window.remna.releaseWorkspace(picked.id)
      selected.current = picked
      setWorkspace(picked)
    }),
    release: () => local(release)
  }

  function go(target: Destination, confirmed = false) {
    if (busy || ui.pending) return
    if (target.view === 'session' && session?.interviewId === target.query.interviewId) return
    if (!confirmed && dirty) return setDiscard(target)
    setDiscard(undefined)
    void local(async current => {
      // Only a just-saved native selection can carry into the matching new session.
      const keep = view === 'home' && target.view === 'start' && project?.id === target.id && !session
      if (!await ui.leave(keep) || !current()) return
      setDirty(false)
      setPage(value => value + 1)
      if (target.view === 'cards') return showCards()
      if ('id' in target) setProjectId(target.id)
      if (target.view === 'session') {
        setView('home')
        await ui.open(target.query)
      } else setView(target.view)
    })
  }

  function save(input: SaveInterviewProject) {
    void local(async current => {
      const saved = await window.remna.saveInterviewProject(input)
      if (!current()) return
      ++indexVersion.current
      setIndex(old => old && { ...old, projects: [saved, ...old.projects.filter(item => item.id !== saved.id)] })
      setProjectId(saved.id)
      setView('home')
      setDirty(false)
    })
  }

  function remove(item: InterviewProject) {
    void local(async current => {
      await release()
      if (!current()) return
      await window.remna.deleteInterviewProject({ id: item.id, expectedRevision: item.revision })
      if (!current()) return
      ++indexVersion.current
      setIndex(old => old && { ...old, projects: old.projects.filter(p => p.id !== item.id) })
      setProjectId(undefined)
      setView('home')
      setDirty(false)
    })
  }

  const controls = { go, disabled }
  return <>
    <Sidebar interview disabled={busy || !!ui.pending} switchSpace={() => go({ view: 'cards' })}>
      {index ? <ProjectSidebar {...controls} projects={index.projects} project={project} tree={index.tree}
        session={session} /> : <div className="grow" />}
      <div className="rail-footer">
        <button aria-label="模型设置" title="模型设置" disabled={disabled || !!session?.grantId}
          onClick={() => useView.setState({ settingsOpen: 'text' })}>
          <Settings />设置
        </button>
        {project && <div className="toolbar">
          <button aria-label="项目概览" title="项目概览" disabled={disabled} onClick={() => go({ view: 'home', id: project.id })}>
            <LayoutList />
          </button>
          <button aria-label="项目设置" title="项目设置" disabled={disabled} onClick={() => go({ view: 'settings', id: project.id })}>
            <Settings2 />
          </button>
        </div>}
      </div>
    </Sidebar>
    <main className={collapsed ? 'interviews collapsed' : 'interviews'} aria-label="AI 面试">
      <header>
        <ToggleSidebar />
        {project && view !== 'new' && (session || view !== 'home') ?
          <button className="project-crumb" disabled={disabled} onClick={() => go({ view: 'home', id: project.id })}>
            {!session && <ChevronLeft />}
            <span className="truncate">{project.name}</span>
          </button> : <strong>AI 面试</strong>}
        {session && <>
          <ChevronRight size={14} className="quiet shrink-0" />
          <h1 className="truncate">{active?.title ?? session.topic}</h1>
        </>}
        {session?.grantId && <button className="ml-auto shrink-0" aria-label="暂停面试" title="暂停面试"
          disabled={busy || (!!ui.pending && !ui.started)} onClick={ui.pause}><Pause /></button>}
      </header>
      <section className="content" ref={content}>
        <div className="project interview-sheet grid gap-5">
          {backend !== 'ready' && <p role="alert">本地后端已断开。请保留未提交的文字，重连后核对记录并重新授权。</p>}
          {failed && <div className="row setup-note">
            <p role="alert">无法读取项目或会话列表</p>
            <button onClick={() => setRetry(value => value + 1)}>重新加载</button>
          </div>}
          {error && <p role="alert">{error}</p>}
          {ui.error && <div className="row setup-note">
            <p role="alert">{ui.error}</p>
            {retryQuery && <button disabled={disabled} onClick={() => ui.open(retryQuery)}>刷新记录</button>}
          </div>}
          {ui.notice && <p className="project-note" role="status">{ui.notice}</p>}
          {!index ? !failed && <small>正在读取面试项目…</small>
            : !project || editing ? <ProjectSettings key={page}
              project={view === 'settings' ? project : undefined} disabled={disabled} save={save} remove={remove}
              dirty={setDirty} directory={directory} cancel={project ? () => go({ view: 'home', id: project.id }, true) : undefined} />
            : session || view === 'start' ? <InterviewPanel key={page} ui={ui} disabled={disabled} project={project} endpoint={endpoint}
              directory={directory} onDirty={setDirty} rounds={active?.rounds ?? []} go={go} />
            : ui.pending ? <small>正在读取本机记录…</small>
            : <Overview {...controls} project={project} sessions={Array.from(sessions?.values() ?? [])} />}
        </div>
      </section>
    </main>
    {discard && <DiscardChanges stay={() => setDiscard(undefined)} leave={() => go(discard, true)} />}
  </>
}
