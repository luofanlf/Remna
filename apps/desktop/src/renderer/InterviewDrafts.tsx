import { useState } from 'react'
import type { Interview, ProjectDraft } from '../shared/interview'
import { InterviewRecord } from './InterviewRecord'
import { DeckDialog } from './DeckDialog'
import { useView } from './store'
import type { InterviewController } from './useInterview'

type Change = Pick<ProjectDraft, 'front' | 'back' | 'deckId' | 'revision'>
interface Props {
  session: Interview
  ui: InterviewController
  disabled: boolean
  dirty: (value: boolean) => void
}

export function InterviewDrafts({ session, ui, disabled, dirty }: Props) {
  const decks = useView(state => state.library.decks)
  const [creating, setCreating] = useState(false)
  const [edits, setEdits] = useState<Record<string, Change>>({})
  const [choices, setChoices] = useState<Record<string, { key: string; checked: boolean }>>({})
  const { batch, batchReport, sessionId } = session
  if (!batch || !batchReport) return null
  const editable = session.phase !== 'ended'
  const pending = batch.drafts.filter(item => item.status === 'pending')
  const hasChanges = !!Object.keys(edits).length

  function checked(draft: ProjectDraft) {
    const choice = choices[draft.id]
    return choice?.key === draft.duplicateKey ? choice.checked : !draft.duplicates.length
  }
  const selected = pending.filter(checked)

  function update(id: string, value?: Change) {
    const next = { ...edits }
    if (value) next[id] = value
    else delete next[id]
    dirty(!!Object.keys(next).length)
    setEdits(next)
  }

  async function save(id: string, edit: Change) {
    if (await ui.command({ action: 'edit', id, ...edit })) {
      setChoices(old => {
        const next = { ...old }
        delete next[id]
        return next
      })
      update(id)
    }
  }

  return <div className="drafts grid gap-3">
    <div className="row">
      <small>第 {batchReport.version} 版复盘 · 待审核 {pending.length} 张</small>
      {editable && !!pending.length && <button disabled={disabled} onClick={() => setCreating(true)}>新建分类</button>}
      {creating && <DeckDialog preserveStudy close={() => setCreating(false)} />}
    </div>
    {batch.emptyReason && <p>{batch.emptyReason}</p>}
    {batch.drafts.map(draft => {
      const { id, revision } = draft
      const edit = edits[id]
      const { front, back, deckId } = edit ?? draft
      const validDeck = decks.some(deck => deck.id === deckId)
      if (draft.status !== 'pending' || !editable) return <section key={id}>
        <small>{draft.status === 'accepted' ? '已入库' : '未采用'}</small>
        <p>{front}</p>
        {edit && <><p>{back}</p><small>草稿状态已变化，本次修改未保存。</small>
          <button onClick={() => update(id)}>放弃修改</button></>}
      </section>
      function modify(value: Partial<Change>) {
        update(id, { front, back, deckId, revision: edit?.revision ?? revision, ...value })
      }
      return <section key={id}>
        <div className="row">
          <label className="row"><input type="checkbox" checked={checked(draft)}
            disabled={disabled || !!edit} onChange={event => setChoices({ ...choices,
              [id]: { key: draft.duplicateKey, checked: event.target.checked } })} />
            {draft.duplicates.length ? '保留副本' : '加入卡库'}
          </label>
          <button className="quiet" disabled={disabled || !!edit}
            onClick={() => ui.command({ action: 'reject', id, revision })}>拒绝这张</button>
        </div>
        <p className="quiet text-sm">{draft.reason}</p>
        <details>
          <summary className="quiet">核对原答和第 {batchReport.version} 版复盘</summary>
          <InterviewRecord sessionId={sessionId} interviewId={session.interviewId} items={batchReport.items}
            turns={session.turns.filter(turn => draft.turnIds.includes(turn.turnId))} />
        </details>
        <label>草稿正面<textarea rows={2} value={front} maxLength={4000} disabled={disabled}
          onChange={event => modify({ front: event.target.value })} /></label>
        <label>草稿背面<textarea rows={3} value={back} maxLength={20000} disabled={disabled}
          onChange={event => modify({ back: event.target.value })} /></label>
        <label>卡片分类<select value={validDeck ? deckId : ''} disabled={disabled}
          onChange={event => modify({ deckId: event.target.value })}>
          {!validDeck && <option value="" disabled>{deckId ? '原分类已删除，请重新选择' : '请选择存入分类'}</option>}
          {decks.map(deck => <option value={deck.id} key={deck.id}>{deck.name}</option>)}
        </select></label>
        {edit ? <>
          <small>{edit.revision !== revision ? '草稿已更新，请先复制本地修改，放弃修改后再核对。' : '保存修改后会重新查重。'}</small>
          <footer><button disabled={disabled} onClick={() => update(id)}>放弃修改</button>
            <button className="outline-btn" onClick={() => save(id, edit)}
              disabled={disabled || !validDeck || !front.trim() || !back.trim() || edit.revision !== revision}>保存修改</button>
          </footer>
        </> : !!draft.duplicates.length && <small>正面与「{draft.duplicates.join('」「')}」中的卡片或草稿重复，默认不入库。</small>}
      </section>
    })}
    {!!pending.length && editable && <footer className="project-footer">
      <small>{hasChanges ? '请先保存或放弃修改。' : '未勾选的草稿会保留。'}</small>
      <button className="primary" disabled={disabled || hasChanges || !selected.length ||
        selected.some(item => !decks.some(deck => deck.id === item.deckId))}
        onClick={() => ui.command({ action: 'accept', batchId: batch.id, items: selected.map(item => ({
          id: item.id, revision: item.revision, front: item.front, back: item.back, deckId: item.deckId,
          duplicateKey: item.duplicateKey, allowDuplicate: !!item.duplicates.length
        })) })}>确认入库 {selected.length} 张</button>
    </footer>}
  </div>
}
