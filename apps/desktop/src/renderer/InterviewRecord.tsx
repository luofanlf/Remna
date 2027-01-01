import { useEffect, useState } from 'react'
import type { Evidence, EvidenceRequest, InterviewSource, Report, Turn } from '../shared/interview'
import type { Reference } from '../shared/library'

const verdict = { correct: '答对', partial: '有遗漏', incorrect: '存在误解', unverified: '无法核实' }

function EvidenceView({ number, ...query }: EvidenceRequest & { number: number }) {
  const [source, setSource] = useState<Evidence>()
  const [error, setError] = useState(false)
  async function read() {
    if (source) return
    setError(false)
    try { setSource(await window.remna.interviewEvidence(query)) }
    catch { setError(true) }
  }
  const path = source?.arguments.path
  const card = source?.tool === 'search_cards'
  const pattern = card ? source.arguments.keyword : source?.arguments.pattern
  const lines = source?.result.items
  return <details className="project-evidence" onToggle={event => {
    if (event.currentTarget.open) void read()
  }}>
    <summary>查看依据 {number}{typeof path === 'string' && ' · ' + path}</summary>
    {error ? <p role="alert">无法读取本机依据，请收起后重试。</p> : source ? <>
      <small>{new Date(source.createdAt).toLocaleString()} · {card ? '参考卡片' : source.tool === 'grep' ? '搜索' : '读取'}
        {typeof pattern === 'string' && !!pattern && '「' + pattern + '」'}</small>
      <pre>{Array.isArray(lines) ? lines.map(line => {
        if (card && typeof line?.front === 'string' && typeof line.back === 'string') {
          return '正面 · ' + line.front + '\n背面 · ' + line.back + (line.partial ? ' …（已截取）' : '')
        }
        if (!line || typeof line !== 'object' || typeof line.text !== 'string') return JSON.stringify(line)
        return (line.path ? line.path + ' ' : '') + line.line + '  ' + line.text + (line.clipped ? ' …' : '')
      }).join('\n') : JSON.stringify(source.result, null, 2)}</pre>
      {source.result.truncated === true && <small>当时只读取了部分内容。</small>}
    </> : <small>正在读取本机记录…</small>}
  </details>
}

interface RecordProps {
  sessionId: string
  interviewId: string
  turns: Turn[]
  items?: Report['items']
  showEvidence?: boolean
}

export function InterviewRecord({ sessionId, interviewId, turns, items = [], showEvidence = true }: RecordProps) {
  return <div className="project-record">
    {turns.map(turn => {
      const item = items.find(entry => entry.turnId === turn.turnId)
      const sources = [...new Set([...turn.evidenceIds, ...(item?.evidenceIds ?? [])])]
      return <section key={turn.turnId}>
        <div className="row">
          <small>{turn.focus ? (turn.parentTurnId ? '追问' : '主问') + ' · ' + turn.focus : '导入问答 · 第 ' + turn.turnId.slice(1) + ' 题'}</small>
          {item && <strong className="project-verdict" data-verdict={item.verdict}>{verdict[item.verdict]}</strong>}
        </div>
        <p className="font-medium">{turn.question}</p>
        <p className="quiet">{turn.skipped ? '已跳过' : turn.answer === null ? '未提交回答' : '你的原答'}</p>
        {turn.answer && <p>{turn.answer}</p>}
        {turn.reference && <div className="project-note">
          <small>你提供的参考资料</small><p>{turn.reference}</p>
        </div>}
        {item && <>
          <p>{item.reason}</p>
          {item.referenceAnswer && <div className="project-note">
            <small>参考回答</small><p>{item.referenceAnswer}</p>
          </div>}
        </>}
        {showEvidence && sources.map((id, index) => <EvidenceView key={interviewId + id}
          sessionId={sessionId} interviewId={interviewId} evidenceId={id} number={index + 1} />)}
      </section>
    })}
  </div>
}

// Optional local provenance must never block flipping, self-rating or offline practice.
export function CardInterviewSource({ card }: { card: Reference }) {
  const [source, setSource] = useState<InterviewSource>(null)
  const { id, revision } = card
  useEffect(() => {
    let live = true
    setSource(null)
    void window.remna.interviewSource({ id, revision }).then(result => {
      if (live) setSource(result)
    }).catch(() => {})
    return () => { live = false }
  }, [id, revision])
  if (!source) return null
  return <details className="project">
    <summary className="quiet">{source.imported ? '导入问答来源' : '面试来源'} · {source.topic} · 第 {source.version} 版复盘</summary>
    {source.stale && <small>卡片已编辑，以下记录对应最初入库的版本。</small>}
    <InterviewRecord sessionId={source.sessionId} interviewId={source.interviewId} turns={source.turns} items={source.items} />
  </details>
}
