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

  if (!report.points.length) return <p>本次复盘没有建议制卡的知识点，可以只保留记录。</p>
  const canGenerate = latest && !!session.grantId
  return <div className="grid gap-3">
    <h3>建议复习的知识点</h3>
    {!latest && <small>这是旧版报告，请切换到最新版本再选点制卡。</small>}
    {report.points.map(point => <label className="project-point" key={point.pointId}>
      <input type="checkbox" checked={selected.includes(point.pointId)}
        disabled={disabled || !canGenerate} onChange={event => setSelected(event.target.checked
          ? [...selected, point.pointId] : selected.filter(id => id !== point.pointId))} />
      <span>{point.title}<small className="block">{point.reason}</small></span>
    </label>)}
    {!!chosen.length && <>
      <small>本批将把已选 {chosen.length} 个知识点、以下问答、相关评价及依据发给 {session.service}。每批最多 10 张，可能计费。</small>
      <InterviewRecord sessionId={session.sessionId} interviewId={session.interviewId} turns={turns} items={report.items} />
    </>}
    {canGenerate && <footer className="project-footer">
      <small>{chosen.length ? '草稿经你确认后才加入卡库。' : '勾选想做成闪卡的知识点。'}</small>
      <button className="primary" disabled={disabled || !chosen.length} onClick={generate}>生成草稿</button>
    </footer>}
  </div>
}

export function InterviewReport({ session, ui, disabled, modified, dirty }:
  Props & { modified: boolean; dirty: (value: boolean) => void }) {
  const { turns, sessionId, interviewId, partial, report, batch, batches } = session
  const [drafts, setDrafts] = useState(false)
  const answered = turns.filter(turn => turn.answer !== null)
  const skipped = turns.filter(turn => turn.skipped)
  const extras = turns.filter(turn => turn.parentTurnId)
  const showDrafts = drafts && batch
  const pendingDrafts = batch?.drafts.filter(item => item.status === 'pending') ?? []
  const target = ui.cardsTaskId && session.grantId
    ? { taskId: ui.cardsTaskId, sessionId, interviewId, grantId: session.grantId } : undefined
  const canReview = session.grantId && !!answered.length
  const generate = <div className="grid gap-2">
    <small>复盘会将{partial ? '未完成部分的' : '全部已答题的'}原问答和相关依据发送给 {session.service}。
      {session.imported ? '仅使用已导入的内容。未提供参考资料的题目无法核实，不能制卡。'
        : '可按需只读「' + session.project + '」补充依据。'}可能分批调用并计费。</small>
    <button disabled={disabled} className={report ? 'outline-btn' : 'primary'} onClick={() => ui.run({ action: 'review' })}>
      {partial ? '继续复盘' : report ? '重新生成复盘' : '生成复盘'}
    </button>
  </div>
  const totalPending = batches.reduce((total, item) => total + item.pending, 0)
  return <>
    <div className="row">
      <small>共 {turns.length} 题（含 {extras.length} 次追问），已答 {answered.length} 题，跳过 {skipped.length} 题</small>
      {batch && <div className="switch">
        <button aria-pressed={!drafts} disabled={modified || disabled} onClick={() => setDrafts(false)}>复盘</button>
        <button aria-pressed={drafts} disabled={disabled} onClick={() => setDrafts(true)}>草稿 {totalPending}</button>
      </div>}
    </div>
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
        <div className="project-note"><small>整场复盘 · 第 {report.version} 版</small><p>{report.summary}</p></div>
      </>}
      {!!turns.length && <details open={!report || undefined} key={'record-' + (report?.reportId ?? 'questions')}>
        <summary>{report ? '逐题评价与原始问答' : '原始问答记录'}</summary>
        <InterviewRecord sessionId={sessionId} interviewId={interviewId} turns={turns} items={report?.items} />
      </details>}
      {report && <Points key={'points-' + report.reportId} session={session} ui={ui} report={report}
        disabled={disabled} reviewDrafts={() => setDrafts(true)} />}
      {canReview && report && !partial && <details>
        <summary>需要再复盘一次？</summary>
        <p>新报告完成后需要重新选择复习点。旧报告、草稿和已入库的卡片都会保留。</p>
        {generate}
      </details>}
    </>}
  </>
}
