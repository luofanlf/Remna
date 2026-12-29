// The backend supplies both timestamps. Only human-readable labels are derived here.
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
