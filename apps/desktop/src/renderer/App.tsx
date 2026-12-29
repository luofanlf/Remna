import { BackupDialog } from './BackupDialog'
import { ImportDialog } from './ImportDialog'
import { SettingsDialog } from './SettingsDialog'
import { dueLabel } from '../shared/queue'
import { useState, useEffect } from 'react'
import { DeckDialog } from './DeckDialog'
import { Archive, Sparkles, Settings, Pencil, Plus, Folder, Layers, PanelLeft, CalendarCheck, GalleryVerticalEnd } from 'lucide-react'
import { CardDialog, type EditCard } from './CardDialog'
import { Study } from './Study'
import { change, navigate, orderedCards, refresh, reviewCards, startPractice, useView } from './store'

export function App() {
  const { library, today, deckId, collapsed, practice, selected, backend } = useView()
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
    if (window.remna.v2) return window.remna.onBackendState(state => {
      useView.setState({ backend: state })
      if (state === 'ready') reload()
    })
  }, [])
  const deck = library.decks.find(item => item.id === deckId)
  const cards = library.cards.filter(card => !deckId || card.deckId === deckId)
  const [clock, setClock] = useState(0)
  const now = library.at ?? Date.now()
  const due = reviewCards(library, cards)
  const scope = deck ?? library
  const next = window.remna.v2 ? scope.nextRefreshAt ?? Infinity : cards.reduce((soonest, card) => card.dueAt && card.dueAt > now
    ? Math.min(soonest, card.dueAt) : soonest, Infinity)
  useEffect(() => {
    if (backend !== 'ready') return
    const wake = () => {
      if (window.remna.v2) reload()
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
    if (window.remna.v2) reload()
  }
  const rows = practice ? orderedCards(cards, practice) : today ? due : cards
  const complete = (practice || today) && !selected && (practice || !rows.length)
  const practiceButton = <button className="outline-btn" disabled={backend !== 'ready'}
    onClick={() => void startPractice(cards).catch(() => setError('读取加练队列失败，请重试'))}>
    {practice ? '再练一轮' : today ? '继续加练' : '自由加练'}
  </button>
  const counts = new Map<string, number>()
  if (!window.remna.v2) for (const card of library.cards) counts.set(card.deckId, (counts.get(card.deckId) ?? 0) + 1)

  return <div className="shell">
    {!collapsed && <aside>
      <div className="brand"><GalleryVerticalEnd size={21} strokeWidth={2.1} />Remna</div>
      <button className="create-ai" onClick={() => setImporting(true)}><Sparkles />AI 制卡</button>
      <nav aria-label="分类">
        <button aria-pressed={!deckId} onClick={() => openScope({ deckId: null })}>
          <Layers />全部分类<small>{library.total ?? library.cards.length}</small>
        </button>
        <div className="row section-label">分类<button aria-label="新建分类" onClick={() => setEditing('new')}><Plus /></button></div>
        {library.decks.map(item => <button key={item.id} aria-pressed={item.id === deckId}
          onClick={() => openScope({ deckId: item.id })}>
          <Folder /><span className="truncate">{item.name}</span><small>{item.total ?? counts.get(item.id) ?? 0}</small>
        </button>)}
      </nav>
      <button className="settings" onClick={() => setBackup(true)}><Archive />备份与恢复</button>
      <button className="settings" onClick={() => useView.setState({ settingsOpen: 'text' })}><Settings />模型设置</button>
    </aside>}
    {importing && <ImportDialog close={() => setImporting(false)} />}
    {backup && <BackupDialog close={() => setBackup(false)} />}
    {settings && <SettingsDialog initial={settings} close={() => useView.setState({ settingsOpen: null })} />}
    <main className={collapsed ? 'collapsed' : ''}>
      <header>
        <button aria-label="切换侧栏" onClick={() => useView.setState({ collapsed: !collapsed })}><PanelLeft /></button>
        <strong className="truncate">{deck?.name ?? '全部分类'}</strong>
        {deck && <button aria-label="编辑分类" onClick={() => setEditing('edit')}><Pencil /></button>}
        <div className="switch">
          <button aria-pressed={today} onClick={() => openScope({ today: true })}>今日复习 {scope.due ?? due.length}</button>
          <button aria-pressed={!today} onClick={() => openScope({ today: false })}>全部卡片 {scope.total ?? cards.length}</button>
        </div>
      </header>
      {editing && <DeckDialog deck={editing === 'edit' ? deck : undefined} close={() => setEditing(null)} />}
      {editor && <CardDialog edit={editor} close={() => setEditor(null)} />}
      <section className="content">
        {backend !== 'ready' ? <p role="alert">{backend === 'restarting'
          ? '本地后端正在重启，已保留当前输入。' : '本地后端无法连接，请复制未保存的内容后重启应用。'}</p>
          : error && <div className="row"><p role="alert">{error}</p><button onClick={reload}>刷新卡库</button></div>}
        {selected && rows.some(card => card.id === selected) ? (
          <Study key={(practice ? 'practice' : today ? 'review' : 'browse') + selected}
            cards={rows} selected={selected} edit={setEditor} />
        ) : complete && cards.length ? (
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
            <div className="row">
              <h1>{today ? '今日复习' : '全部卡片'}</h1>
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
              <small>可以手动创建，或用 AI 从笔记中生成卡片。</small>
              <div className="row">
                {!library.decks.length
                  ? <button className="primary" onClick={() => setEditing('new')}>创建第一个分类</button>
                  : today && <button className="primary" onClick={() => setEditor({})}><Plus />新建卡片</button>}
                <button className="outline-btn" onClick={() => setImporting(true)}><Sparkles />导入资料制卡</button>
              </div>
            </div> : <div className="library">
              <div className="columns"><span>卡片正面</span><span>分类</span><span>下次复习</span></div>
              {rows.map(card => <button className="columns item" key={card.id}
                onClick={() => useView.setState({ selected: card.id })}>
                <span className="truncate">{card.front}</span>
                <span className="truncate">{library.decks.find(item => item.id === card.deckId)?.name}</span>
                <span>{dueLabel(card.dueAt, now)}</span>
              </button>)}
            </div>}
          </>
        )}
      </section>
    </main>
  </div>
}
