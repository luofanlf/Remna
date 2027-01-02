import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Deck } from '../shared/library'
import { change, useView } from './store'

export function DeckDialog({ deck, close, onCreated, preserveStudy }: {
  deck?: Deck
  close: () => void
  onCreated?: (id: string) => void
  preserveStudy?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const { library } = useView()
  const count = deck?.total ?? 0
  const targets = library.decks.filter(item => item.id !== deck?.id)
  useEffect(() => { dialog.current?.showModal() }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = new FormData(event.currentTarget)
    const name = String(fields.get('name') ?? '').trim()
    if (!deleting && !name) return setError('请输入分类名称')
    setBusy(true)
    try {
      if (deleting && deck) {
        const moveTo = String(fields.get('target') ?? '') || undefined
        await change({ op: 'deleteDeck', id: deck.id, moveTo })
      } else if (deck) {
        await change({ op: 'renameDeck', id: deck.id, name })
      } else if (preserveStudy || onCreated) {
        // Creating a destination from an interview must not switch the study queue.
        const library = await window.remna.library({ op: 'createDeck', name })
        useView.setState({ library })
        const created = library.decks.find(item => item.name === name)
        if (created) onCreated?.(created.id)
      } else {
        await change({ op: 'createDeck', name })
      }
      close()
    } catch (err) {
      setError(String(err))
      setBusy(false)
    }
  }

  return <dialog ref={dialog} onCancel={close} aria-labelledby="deck-title">
    <form onSubmit={submit}>
      <h2 id="deck-title">{deleting ? '删除分类' : deck ? '编辑分类' : '新建分类'}</h2>
      {deleting ? <>
        <p>确认删除「{deck?.name}」？</p>
        {count > 0 && (targets.length ? <label>将 {count} 张卡片移至
          <select name="target" required defaultValue="">
            <option disabled value="">选择分类</option>
            {targets.map(other => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        </label> : <p>请先新建其他分类，用于接收现有的 {count} 张卡片。</p>)}
      </> : <label className="dialog-field">分类名称<input name="name" autoFocus maxLength={60} required defaultValue={deck?.name} /></label>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {deck && !deleting && <button type="button" className="danger" onClick={() => {
          setDeleting(true)
          setError('')
        }}>删除分类</button>}
        <button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={busy || (deleting && !!count && !targets.length)}>
          {deleting ? '确认删除' : '保存'}
        </button>
      </footer>
    </form>
  </dialog>
}
