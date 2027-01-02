import { useState } from 'react'
import type { Interview, Report } from '../shared/interview'
import { InterviewRecord } from './InterviewRecord'
import { InterviewDrafts } from './InterviewDrafts'
import { DraftChecks } from './DraftChecks'
import type { InterviewController } from './useInterview'

interface Props {
  session: Interview
  ui: InterviewController
  disabled: boolean
}

function Points({ session, report, ui, disabled, reviewDrafts }: Props & { report: Report; reviewDrafts: () => void }) {
  const [selected, setSelected] = useState<string[]>([])
  const chosen = report.points.filter(point => selected.includes(point.pointId))
  const ids = new Set(chosen.flatMap(point => point.turnIds))
  const turns = session.turns.filter(turn => ids.has(turn.turnId))
  const latest = session.reports[0]?.id === report.reportId

  async function generate() {
    if (await ui.run({ action: 'cards', reportId: report.reportId, reportVersion: report.version, pointIds: selected })) {
      reviewDrafts()
    }
  }

  if (!report.points.length) return <p>本次复盘没有适合制卡的知识点。</p>
  const canGenerate = latest && !!session.grantId
  return <div className="grid gap-3">
    <h3>建议复习</h3>
    {!latest && <p>切换到最新报告后可制卡。</p>}
    {report.points.map(point => <label className="project-point" key={point.pointId}>
      <input type="checkbox" checked={selected.includes(point.pointId)}
        disabled={disabled || !canGenerate} onChange={event => setSelected(event.target.checked
          ? [...selected, point.pointId] : selected.filter(id => id !== point.pointId))} />
      <span>{point.title}</span>
    </label>)}
    <details>
      <summary>推荐理由</summary>
      {report.points.map(point => <p key={point.pointId}><strong>{point.title}</strong> · {point.reason}</p>)}
    </details>
    {!!chosen.length && <details>
      <summary>核对所选问答与依据</summary>
      <InterviewRecord sessionId={session.sessionId} interviewId={session.interviewId} turns={turns} items={report.items} />
    </details>}
    {canGenerate && <footer className="project-footer">
      {!!chosen.length && <small className="flex-1">将向 {session.service} 发送所选 {chosen.length} 个知识点及相关问答、评价和依据。最多生成 10 张，可能计费。</small>}
      <button className="primary ml-auto" disabled={disabled || !chosen.length} onClick={generate}>生成草稿</button>
    </footer>}
  </div>
}

export function InterviewReport({ session, ui, disabled, modified, dirty, drafts, reviewDrafts }:
  Props & { modified: boolean; dirty: (value: boolean) => void; drafts: boolean; reviewDrafts: () => void }) {
  const { turns, sessionId, interviewId, partial, report, batch, batches } = session
  const answered = turns.filter(turn => turn.answer !== null)
  const showDrafts = drafts && batch
  const pendingDrafts = batch?.drafts.filter(item => item.status === 'pending') ?? []
  const target = ui.cardsTaskId && session.grantId
    ? { taskId: ui.cardsTaskId, sessionId, interviewId, grantId: session.grantId } : undefined
  const canReview = session.grantId && !!answered.length
  const generate = <div className="grid gap-2">
    <small>将向 {session.service} 发送{partial ? '待复盘的' : '全部已答题的'}原问答和相关依据，可能分批计费。
      {session.imported
        ? <>仅使用导入内容。{answered.some(turn => !turn.reference) && '缺少参考资料的题目不能制卡。'}</>
        : '可只读查询已授权的' + [session.workspaceName && '代码仓库', session.sourceDeckId && '卡片分类']
          .filter(Boolean).join('和') + '。'}</small>
    <button disabled={disabled} className={report ? 'outline-btn' : 'primary'} onClick={() => ui.run({ action: 'review' })}>
      {partial ? '继续复盘' : report ? '重新生成复盘' : '生成复盘'}
    </button>
  </div>
  return <>
    <h2>{showDrafts ? '审核闪卡' : '面试复盘'}</h2>
    {!modified && (target || showDrafts) && <div hidden={ui.pending !== 'cards' && !showDrafts}>
      <DraftChecks key={ui.cardsTaskId ?? batch?.id + ':' + session.revision} running={ui.pending === 'cards'} target={target}
        cards={pendingDrafts} batchId={batch?.id}
        recheck={batch && pendingDrafts.length && !disabled
          ? () => ({ sessionId, interviewId, batchId: batch.id }) : undefined} />
    </div>}
    {showDrafts ? <>
      {batches.length > 1 && <label>制卡批次<select value={batch.id} disabled={disabled || modified}
        onChange={event => ui.open({ sessionId, interviewId, batchId: event.target.value })}>
        {batches.map((entry, index) => <option key={entry.id} value={entry.id}>
          第 {batches.length - index} 批 · 复盘第 {entry.version} 版 · 待审 {entry.pending} 张
        </option>)}
      </select></label>}
      <InterviewDrafts key={batch.id} disabled={disabled} session={session} ui={ui} dirty={dirty} />
    </> : <>
      {session.reason && <small>{session.reason}</small>}
      {!answered.length && <p>没有提交过回答，已保留本场记录。</p>}
      {partial && <div className="project-note">
        <strong>复盘第 {partial.version} 版尚未完成</strong>
        <p>已核对 {partial.coveredTurnIds.length} / {answered.length} 题。待核对第 {
          turns.flatMap((turn, i) => turn.answer && !partial.coveredTurnIds.includes(turn.turnId) ? [i + 1] : [])
            .join('、')} 题。</p>
        <details><summary>查看已完成部分</summary>
          <p>{partial.summary}</p>
          <InterviewRecord sessionId={sessionId} interviewId={interviewId}
            turns={turns.filter(t => partial.coveredTurnIds.includes(t.turnId))}
            items={partial.items} />
        </details>
      </div>}
      {canReview && (!report || partial) && generate}
      {report && <>
        {session.reports.length > 1 && <label>复盘版本<select value={report.reportId} disabled={disabled}
          onChange={event => ui.open({ sessionId, interviewId, reportId: event.target.value })}>
          {session.reports.map(({ id, version }) => <option value={id} key={id}>第 {version} 版</option>)}
        </select></label>}
        <div className="interview-summary"><p>{report.summary}</p></div>
      </>}
      {!!turns.length && <details open={!report || undefined} key={'record-' + (report?.reportId ?? 'questions')}>
        <summary>{report ? '逐题评价与原始问答' : '原始问答记录'}</summary>
        <InterviewRecord sessionId={sessionId} interviewId={interviewId} turns={turns} items={report?.items} />
      </details>}
      {report && <Points key={'points-' + report.reportId} session={session} ui={ui} report={report}
        disabled={disabled} reviewDrafts={reviewDrafts} />}
      {canReview && report && !partial && <details>
        <summary>重新复盘</summary>
        <p>新报告需重新选择知识点。原报告、草稿和卡片会保留。</p>
        {generate}
      </details>}
    </>}
  </>
}
