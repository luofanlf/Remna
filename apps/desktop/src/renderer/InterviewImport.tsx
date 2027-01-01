import { useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowUpDown } from 'lucide-react'
import type { ImportedPair } from '../shared/interview'
import type { Consent, Controls } from './InterviewStart'
import { splitInterview } from './interview-paste'
import { useView } from './store'

interface Props extends Controls {
  endpoint: Consent['endpoint']
  workspace: Consent['directory']['workspace']
  project: Consent['project']
  topic: string
  deckId: string
  children: ReactNode
  dirty: (value: boolean) => void
  back: () => void
}

function valid({ question, answer, reference }: ImportedPair) {
  return !!question.trim() && question.length <= 800 && !!answer.trim() && answer.length <= 4000 &&
    (!reference || reference.length <= 2000)
}

export function InterviewImport({ ui, endpoint, workspace, project, disabled, topic, deckId, children, dirty, back }: Props) {
  const [raw, setRaw] = useState('')
  const [pairs, setPairs] = useState<ImportedPair[]>()
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const ready = !!endpoint?.base && !!endpoint.model
  const invalid = pairs?.findIndex(pair => !valid(pair)) ?? -1
  const problem = !topic.trim() ? '请填写面试主题。'
    : invalid >= 0 ? '请检查第 ' + (invalid + 1) + ' 题的内容。' : ''
  useEffect(() => {
    dirty(!!topic.trim() || !!raw.trim())
    return () => dirty(false)
  }, [topic, raw, dirty])

  function parse() {
    try { setPairs(splitInterview(raw)) }
    catch (err) { setError(err instanceof Error ? err.message : '请核对问答格式。') }
  }

  function edit(index: number, fields: Partial<ImportedPair>) {
    setPairs(previous => previous?.map((item, i) => i === index ? { ...item, ...fields } : item))
  }

  function submit() {
    if (!ready || !pairs?.length || problem) return
    void ui.command({ action: 'import', topic, deckId, ...endpoint, projectId: project.id, projectRevision: project.revision,
      pairs: pairs.map(({ question, answer, reference }) =>
        reference?.trim() ? { question, answer, reference } : { question, answer }) })
  }

  return <>
    <div className="row">
      <h3>导入已有问答</h3>
      <button className="quiet" disabled={disabled} onClick={() => raw.trim() ? setDiscard(true) : back()}>
        <ArrowLeft />返回新建会话
      </button>
    </div>
    {discard && <div className="row setup-note" role="alert">
      <small>返回后会丢弃尚未导入的问答。</small>
      <button onClick={() => setDiscard(false)}>继续编辑</button>
      <button className="danger" onClick={back}>放弃并返回</button>
    </div>}
    <fieldset disabled={disabled || discard} className="grid gap-3">
      <small>单独建立面试记录，不读取项目目录、卡片或其他会话。确认导入时仅保存到本机，点击复盘后才发送。
        {workspace && '确认后将释放「' + workspace.name + '」的临时权限。'}</small>
      {children}
      {!pairs ? <>
        <label>粘贴问答<textarea rows={7} value={raw}
          placeholder={'问：Redis 如何保存快照？\n答：使用 RDB。\n参考：可选，填写你已核对的资料。'}
          onChange={event => { setRaw(event.target.value); setError('') }} /></label>
        <small>每题用「问：」「答：」分行标明角色，也支持 Q / A。可另起一行加「参考：」。一次最多 10 题。</small>
        {error && <small role="alert">{error}</small>}
        <button className="primary" disabled={!raw.trim()} onClick={parse}>核对问答</button>
      </> : <>
        <div className="project-note">
          <strong>请核对 {pairs.length} 组问答的角色和分段</strong>
          <p>只用你提供的参考资料核实回答。缺少依据的题目可以复盘，无法用于制卡。</p>
        </div>
        {pairs.map((pair, i) => {
          const label = '第 ' + (i + 1) + ' 题'
          return <section className="grid gap-2 border-t border-neutral-500/20 pt-3" key={i}>
            <div className="row">
              <h3 className="mr-auto">{label}</h3>
              <button onClick={() => edit(i, { question: pair.answer, answer: pair.question })}>
                <ArrowUpDown />互换问答
              </button>
              <button className="quiet" disabled={pairs.length === 1}
                onClick={() => setPairs(pairs.filter((_, n) => n !== i))}>移除本题</button>
            </div>
            <label>面试官提问<textarea aria-label={label + '问题'} rows={2} value={pair.question}
              onChange={event => edit(i, { question: event.target.value })} /></label>
            <label>我的回答<textarea aria-label={label + '回答'} rows={3} value={pair.answer}
              onChange={event => edit(i, { answer: event.target.value })} /></label>
            <label>参考资料（选填）<textarea aria-label={label + '参考资料'} rows={2} value={pair.reference ?? ''}
              onChange={event => edit(i, { reference: event.target.value })} /></label>
            {!valid(pair) && <small role="alert">问题和回答必填，分别限 800 和 4000 字。参考资料限 2000 字。</small>}
          </section>
        })}
        <button className="outline-btn" disabled={pairs.length >= 10}
          onClick={() => setPairs([...pairs, { question: '', answer: '' }])}>添加一题</button>
        {ready ? <footer>
          <small className="mr-auto">{problem || '复盘服务 · ' + endpoint.model + ' · ' + endpoint.base}</small>
          <button className="primary" disabled={!!problem} onClick={submit}>确认导入问答</button>
        </footer> : <div className="row setup-note">
          <small>请先配置用于复盘的文本服务。</small>
          <button onClick={() => useView.setState({ settingsOpen: 'text' })}>配置文本模型</button>
        </div>}
      </>}
    </fieldset>
  </>
}
