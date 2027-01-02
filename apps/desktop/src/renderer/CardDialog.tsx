import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { CardSummary } from '../shared/library'
import { change, useView } from './store'

export type EditCard = { card?: CardSummary; back?: string }

export function CardDialog({ edit, close }: { edit: EditCard; close: () => void }) {
  const { library, deckId } = useView()
  const { card, back } = edit
  const dialog = useRef<HTMLDialogElement>(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const data = new FormData(event.currentTarget)
    const fields = {
      deckId: String(data.get('deckId')),
      front: String(data.get('front') ?? '').trim(),
      back: String(data.get('back') ?? '').trim()
    }
    if (!deleting && (!fields.front || !fields.back)) return setError('请填写卡片正反面')
    setBusy(true)
    try {
      if (card && deleting) await change({ op: 'deleteCard', id: card.id, revision: card.revision })
      else if (card) await change({ op: 'editCard', id: card.id, revision: card.revision, ...fields })
      else await change({ op: 'addCard', ...fields })
      if (!deleting && deckId) useView.setState({ deckId: fields.deckId })
      close()
    } catch (err) {
      setError(String(err))
      setBusy(false)
    }
  }

  return <dialog ref={dialog} onCancel={close} className="wide" aria-labelledby="card-title">
    <form onSubmit={submit}>
      <h2 id="card-title">{deleting ? '删除卡片' : card ? '编辑卡片' : '新建卡片'}</h2>
      {deleting ? <p>确认删除「{card?.front}」？</p> : <>
        <label className="dialog-field">所属分类<select name="deckId" defaultValue={card?.deckId ?? deckId ?? library.decks[0].id}>
          {library.decks.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label className="dialog-field"><span>正面</span><textarea name="front" rows={2} autoFocus required maxLength={4000} defaultValue={card?.front} /></label>
        <label className="dialog-field"><span>背面</span><textarea name="back" rows={5} required maxLength={20000} defaultValue={back} /></label>
      </>}
      {error && <p role="alert">{error}</p>}
      <footer>
        {card && !deleting && <button type="button" className="danger" onClick={() => setDeleting(true)}>删除卡片</button>}
        <button type="button" onClick={close}>取消</button>
        <button className="primary" disabled={busy}>{deleting ? '确认删除' : '保存'}</button>
      </footer>
    </form>
  </dialog>
}
