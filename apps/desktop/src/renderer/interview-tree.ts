import type { InterviewSummary } from '../shared/interview'

export interface SessionRow {
  id: string
  title: string
  latest: InterviewSummary
  rounds: InterviewSummary[]
}

// Pages contain rounds, not sessions. Keep the first topic as the stable title
// and open the latest round, even when they arrive on different pages.
export async function interviewTree(list: (offset: number) => Promise<InterviewSummary[]>, current: () => boolean) {
  const groups = new Map<string, Map<string, SessionRow>>()
  let offset = 0
  while (current()) {
    const page = await list(offset)
    if (!current()) return
    for (const row of page) {
      const { projectId, sessionId } = row
      let sessions = groups.get(projectId)
      if (!sessions) groups.set(projectId, sessions = new Map())
      const session = sessions.get(sessionId)
      if (!session) sessions.set(sessionId, { id: sessionId, latest: row, title: row.topic, rounds: [row] })
      else {
        if (row.number === 1) session.title = row.topic
        if (row.number > session.latest.number) session.latest = row
        session.rounds.push(row)
      }
    }
    if (page.length < 20) return groups
    offset += page.length
  }
}
