import { expect, test } from 'vitest'
import { dueLabel, intervalLabel } from './time'

test('使用后端时钟显示新卡、到期和候选间隔', () => {
  const at = Date.UTC(2026, 0, 1)
  expect(dueLabel(null, at)).toBe('新卡')
  expect(dueLabel(at, at)).toBe('已到期')
  expect(dueLabel(at + 1, at)).not.toBe('已到期')
  expect(intervalLabel(at + 60_000, at)).toBe('1 分钟')
  expect(intervalLabel(at + 7_200_000, at)).toBe('2 小时')
  expect(intervalLabel(at + 86_400_000, at)).toBe('1 天')
})
