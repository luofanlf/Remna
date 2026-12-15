import type { CardSummary } from './library'

export function dueCards(cards: CardSummary[], now: number) {
  return cards.filter(card => card.dueAt === null || card.dueAt <= now)
    .sort((a, b) => {
      if (a.dueAt === b.dueAt) return a.id.localeCompare(b.id)
      if (a.dueAt === null) return 1
      if (b.dueAt === null) return -1
      return a.dueAt - b.dueAt
    })
}

export function intervalLabel(due: number, timestamp: number) {
  const minutes = Math.max(1, Math.round((due - timestamp) / 60_000))
  if (minutes < 60) return minutes + ' 分钟'
  if (minutes < 1440) return Math.round(minutes / 60) + ' 小时'
  return Math.round(minutes / 1440) + ' 天'
}

export function dueLabel(timestamp: number | null, now: number) {
  if (timestamp === null) return '新卡'
  if (timestamp <= now) return '已到期'
  return new Date(timestamp).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  })
}

export function practiceCards(cards: CardSummary[]) {
  // Least recently studied first also prioritizes cards untouched today.
  return [...cards].sort((a, b) => (a.lastStudied ?? 0) - (b.lastStudied ?? 0)).slice(0, 5)
}
