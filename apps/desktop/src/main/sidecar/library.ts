import { z } from 'zod'
import { actionSchema, type CardSummary, type Library, type LibraryAction } from '../../shared/library'
import type { Draft, Section } from '../../shared/document'
import { TaskError } from '../task-error'
import { BackendRpcError, type Backend } from './backend'
import type { Session } from './session'

// Only the Python backend orders the queues and computes counts and due dates.
async function pages<T>(limit: number, read: (offset: number) => Promise<T[]>) {
  const all: T[] = []
  while (true) {
    const rows = await read(all.length)
    all.push(...rows)
    if (rows.length < limit) return all
  }
}

const ids = z.array(z.object({ id: z.string() })).transform(rows => rows.map(row => row.id))
const queue = z.object({ cards: ids })
export async function practiceQueue(client: Backend, deckId: unknown) {
  const params = deckId === null ? {} : { deckId: z.uuid().parse(deckId) }
  return queue.parse(await client.request('practice.queue', params)).cards
}

async function library(client: Backend) {
  const first = await client.request('library.list') as Library
  const cards = await pages<CardSummary>(100, async offset => {
    if (!offset) return first.cards
    return (await client.request('library.list', { offset }) as Library).cards
  })
  const review = await pages(100, async offset =>
    queue.parse(await client.request('review.queue', { offset })).cards)
  return { ...first, cards, review }
}

export const documentId = z.string().regex(/^[a-f0-9]{64}$/)
export function documents(client: Backend) {
  return pages(100, async offset =>
    z.array(z.object({ id: documentId, title: z.string() })).parse(await client.request('document.list', { offset })))
}

export async function document(client: Backend, raw: unknown) {
  const id = documentId.parse(raw)
  let title = ''
  const sections = await pages(50, async offset => {
    const source = await client.request('document.get', { id, offset }) as { title: string; sections: Section[] }
    title = source.title
    return source.sections
  })
  return { id, title, sections }
}

export async function batch(client: Backend, raw: unknown) {
  const id = documentId.parse(raw)
  let completed = 0
  const cards = await pages(20, async offset => {
    const page = await client.request('draft.list', { documentId: id, offset }) as { completed: number; cards: Draft[] }
    completed = page.completed
    return page.cards
  })
  return { completed, cards }
}

const methods = {
  createDeck: 'deck.create', renameDeck: 'deck.rename', deleteDeck: 'deck.delete',
  addCard: 'card.create', editCard: 'card.edit', deleteCard: 'card.delete',
  practice: 'practice.record', rate: 'review.confirm', accept: 'draft.accept'
}
export const expired = '复习预览已过期，请重新翻面'
export const conflict = '卡片已更改或删除，请重新打开'
const receipt = z.strictObject({ committed: z.boolean() })

async function committed(client: Backend, action: LibraryAction) {
  const { op, ...params } = action
  if (action.op === 'accept') {
    const value = await client.request('draft.receipt', {
      documentId: action.documentId, ids: action.cards.map(card => card.id)
    })
    return receipt.parse(value).committed
  }
  if (op === 'rate' || op === 'practice') {
    const value = await client.request('study.receipt', { ...params, kind: op === 'rate' ? 'review' : 'practice' })
    return receipt.parse(value).committed
  }
  return false
}

export async function libraryAction(session: Session, client: Backend, input: unknown) {
  const action = actionSchema.parse(input)
  const { op, ...params } = action
  if (op === 'list') return library(client)
  try {
    if (op === 'accept') await client.acceptDrafts(params)
    else await client.request(methods[op], params)
    return await library(client)
  } catch (error) {
    if (client.stopped) {
      const replacement = await session.recover(client)
      if (replacement && !replacement.stopped && await committed(replacement, action)) return library(replacement)
      throw new TaskError('连接中断，请核对最新记录后再操作。复习请重新翻面。', 'state')
    }
    if (error instanceof BackendRpcError && error.code === -32004) {
      if (op === 'createDeck' || op === 'renameDeck') throw new TaskError('该分类名称已存在', 'state')
      if (op === 'rate') throw new TaskError(expired, 'state')
      if (op === 'accept') throw new TaskError('草稿状态已变化或问题重复，请重新查重并核对要保留的副本', 'state')
      if (op === 'editCard' || op === 'deleteCard' || op === 'practice') throw new TaskError(conflict, 'state')
    }
    throw error
  }
}
