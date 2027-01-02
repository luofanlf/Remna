import { InterviewSpace } from './InterviewSpace'
import { Sidebar, ToggleSidebar } from './Sidebar'
import { BackupDialog } from './BackupDialog'
import { ImportDialog } from './ImportDialog'
import { SettingsDialog } from './SettingsDialog'
import { dueLabel } from './time'
import { useState, useEffect } from 'react'
import { DeckDialog } from './DeckDialog'
import { Archive, ChevronRight, Settings, Pencil, Plus, Folder, Layers, CalendarCheck } from 'lucide-react'
import { CardDialog, type EditCard } from './CardDialog'
import { Study } from './Study'
import { change, navigate, orderedCards, refresh, startPractice, useView } from './store'

export function App() {
  const { library, today, deckId, collapsed, practice, selected, backend } = useView()
  const [interview, setInterview] = useState(false)
  const [backup, setBackup] = useState(false)
  const [importing, setImporting] = useState(false)
  const settings = useView(state => state.settingsOpen)
  const [editor, setEditor] = useState<EditCard | null>(null)
  const [editing, setEditing] = useState<'new' | 'edit' | null>(null)
  const [error, setError] = useState('')
  function reload() {
    void refresh().then(() => setError('')).catch(() => setError('刷新卡库失败，请重试'))
  }
  useEffect(() => {
    void change({ op: 'list' }).catch(setError)
    return window.remna.onBackendState(state => {
      useView.setState({ backend: state })
      if (state === 'ready') reload()
    })
  }, [])
  const deck = library.decks.find(item => item.id === deckId)
  const cards = library.cards.filter(card => !deckId || card.deckId === deckId)
  const [clock, setClock] = useState(0)
  const now = library.at
  const scope = deck ?? library
  const next = scope.nextRefreshAt ?? Infinity
  useEffect(() => {
    if (backend !== 'ready') return
    const wake = () => {
      reload()
      setClock(value => value + 1)
    }
    const timer = window.setTimeout(wake, Math.min(60_000, Math.max(250, next - Date.now())))
    window.addEventListener('focus', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [next, clock, backend])
  function openScope(target: { deckId?: string | null; today?: boolean }) {
    navigate(target)
    reload()
  }
  const rows = practice ? orderedCards(cards, practice) : today ? orderedCards(cards, library.review) : cards
  const complete = (practice || today) && !selected && (practice || !rows.length)
  const practiceButton = <button className="outline-btn" disabled={backend !== 'ready'}
    onClick={() => void startPractice().catch(() => setError('读取加练队列失败，请重试'))}>
    {practice ? '再练一轮' : today ? '继续加练' : '自由加练'}
  </button>

  const navigation = <>
    <ToggleSidebar />
    <div className="tabs">
      <button aria-pressed={today} aria-label={`今日复习 ${scope.due}`} title={`待复习 ${scope.due} 张`}
        onClick={() => openScope({ today: true })}>今日复习</button>
      <button aria-pressed={!today} aria-label={`全部卡片 ${scope.total}`} title={`共 ${scope.total} 张`}
        onClick={() => openScope({ today: false })}>全部卡片</button>
    </div>
  </>
  const study = selected && rows.some(card => card.id === selected)

  return <div className="shell">
    {interview ? <InterviewSpace showCards={() => setInterview(false)} /> : <Sidebar switchSpace={() => {
      setInterview(true)
      reload()
    }}>
      <button className="create-ai" onClick={() => setImporting(true)}><span className="pointing-hand" />AI 制卡</button>
      <nav className="decks" aria-label="分类">
        <div className="deck-controls">
          <button aria-pressed={!deckId} onClick={() => openScope({ deckId: null })}>
            <Layers />全部分类<small>{library.total}</small>
          </button>
          <button aria-label="新建分类" title="新建分类" onClick={() => setEditing('new')}><Plus /></button>
        </div>
        {library.decks.map(item => <button key={item.id} aria-pressed={item.id === deckId}
          onClick={() => openScope({ deckId: item.id })}>
          <Folder /><span className="truncate">{item.name}</span><small>{item.total}</small>
        </button>)}
      </nav>
      <div className="rail-footer">
        <button aria-label="模型设置" onClick={() => useView.setState({ settingsOpen: 'text' })}><Settings />设置</button>
        <button aria-label="备份与恢复" title="备份与恢复" onClick={() => setBackup(true)}><Archive /></button>
      </div>
    </Sidebar>}
    {importing && <ImportDialog close={() => setImporting(false)} />}
    {backup && <BackupDialog close={() => setBackup(false)} />}
    {settings && <SettingsDialog initial={settings} close={() => useView.setState({ settingsOpen: null })} />}
    <main hidden={interview} className={collapsed ? 'collapsed' : ''}>
      {!study && <header>
        {navigation}
        {deck && <button className="edit-deck" aria-label="编辑分类" title="编辑分类"
          onClick={() => setEditing('edit')}><span className="truncate">{deck.name}</span><Pencil /></button>}
      </header>}
      {editing && <DeckDialog deck={editing === 'edit' ? deck : undefined} close={() => setEditing(null)} />}
      {editor && <CardDialog edit={editor} close={() => setEditor(null)} />}
      {backend !== 'ready' ? <p className="app-status" role="alert">{backend === 'restarting'
          ? '本地后端正在重启，已保留当前输入。' : '本地后端无法连接，请复制未保存的内容后重启应用。'}</p>
        : error && <div className="row app-status"><p role="alert">{error}</p><button onClick={reload}>刷新卡库</button></div>}
      {study ? (
        <Study key={(practice ? 'practice' : today ? 'review' : 'browse') + selected}
          visible={!interview} cards={rows} selected={selected} edit={setEditor} navigation={navigation}
          editDeck={deck && (() => setEditing('edit'))} />
      ) : <section className="content catalogue">
        {complete && cards.length ? (
          <div className="empty">
            <CalendarCheck />
            <h2>{practice ? '本轮加练完成' : '当前没有到期的卡片'}</h2>
            {Number.isFinite(next) && <small>下次复习 {dueLabel(next, now)}</small>}
            <div className="row">
              <button onClick={() => navigate({ today: false })}>浏览卡片</button>
              {practiceButton}
            </div>
          </div>
        ) : (
          <>
            <div className="row library-top">
              <h1>{today ? '今日清单' : '全部卡片'} <small>{rows.length}</small></h1>
              <div className="toolbar">
                {today && rows.length > 0 && <button className="primary"
                  onClick={() => useView.setState({ selected: rows[0].id })}>开始复习</button>}
                {!today && !!cards.length && practiceButton}
                {!today && !!library.decks.length && <button className="primary" onClick={() => setEditor({})}>
                  <Plus />新建卡片
                </button>}
              </div>
            </div>
            {rows.length === 0 ? <div className="empty">
              <Layers />
              <h2>还没有卡片</h2>
              <div className="row">
                {!library.decks.length
                  ? <button className="primary" onClick={() => setEditing('new')}>创建第一个分类</button>
                  : today && <button className="primary" onClick={() => setEditor({})}><Plus />新建卡片</button>}
                <button className="outline-btn" onClick={() => setImporting(true)}>导入资料制卡</button>
              </div>
            </div> : <div className="library">
              {rows.map(card => <button className="columns item" key={card.id}
                onClick={() => useView.setState({ selected: card.id })}>
                <span className="truncate">{card.front}</span>
                <span className="truncate">{library.decks.find(item => item.id === card.deckId)?.name}</span>
                <span title="下次复习">{dueLabel(card.dueAt, now)}</span>
                <ChevronRight aria-hidden="true" />
              </button>)}
            </div>}
          </>
        )}
      </section>}
    </main>
  </div>
}
