import { expect, test } from 'vitest'
import { candidates, model } from './scheduler'
import { dueCards, intervalLabel, practiceCards } from '../shared/queue'

const time = Date.parse('2026-12-15T23:59:30+08:00')

test('四个候选采用相同时钟，序列化后可以继续调度', () => {
  const initial = candidates(null, time)
  expect(model).toContain('5.4.2')
  expect(initial.map(item => item.grade)).toEqual([1, 2, 3, 4])
  expect(initial).toEqual(candidates(null, time))
  expect(intervalLabel(initial[0].dueAt, time)).toBe('1 分钟')
  for (const item of initial) {
    expect(item.dueAt).toBeGreaterThan(time)
    const next = candidates(item.state, item.dueAt)
    expect(next.every(entry => JSON.parse(entry.state).reps === 2)).toBe(true)
    expect(next.every(entry => entry.dueAt > item.dueAt)).toBe(true)
  }
})

test('逾期卡排在新卡前，跨日后包含刚到期的卡', () => {
  const cards = [null, time + 60000, time, time - 1].map((dueAt, i) => ({
    id: String(i), deckId: 'local', revision: 1, dueAt, front: ''
  }))
  expect(dueCards(cards, time).map(card => card.id)).toEqual(['3', '2', '0'])
  expect(dueCards(cards, time + 60000).map(card => card.id)).toEqual(['3', '2', '1', '0'])
})

test('加练优先挑选尚未练习的卡，每轮最多五张，不改变原队列', () => {
  const cards = [time, time - 1000, null, null, null, null, null].map((lastStudied, i) => ({
    id: String(i), deckId: 'local', revision: 1, dueAt: null, front: '', lastStudied
  }))
  expect(practiceCards(cards).map(card => card.id)).toEqual(['2', '3', '4', '5', '6'])
  expect(practiceCards(cards.slice(0, 2)).map(card => card.id)).toEqual(['1', '0'])
  expect(cards[0].id).toBe('0')
})
