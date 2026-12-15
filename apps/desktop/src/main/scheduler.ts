import { createEmptyCard, fsrs, FSRSVersion, Grades, type CardInput } from 'ts-fsrs'

const scheduler = fsrs({ enable_fuzz: false })
export const model = FSRSVersion + '/defaults-v1'

export function candidates(previous: string | null, now: number) {
  const card: CardInput = previous ? JSON.parse(previous) : createEmptyCard(now)
  const options = scheduler.repeat(card, now)
  return Grades.map(grade => {
    const next = options[grade].card
    return { grade, dueAt: next.due.getTime(), state: JSON.stringify(next) }
  })
}
