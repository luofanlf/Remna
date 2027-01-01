import type { ImportedPair } from '../shared/interview'

const labels = /^(?:(问|问题|面试官|Q|Question)|(答|回答|我|候选人|应聘者|A|Answer)|(参考|参考资料|参考答案|Reference))[ \t]*[:：][ \t]?/i

// Treat only line-leading speaker labels as separators. Preserve unlabelled
// lines, including indentation, code and pasted JSON, inside the current field.
export function splitInterview(text: string): ImportedPair[] {
  const pairs: ImportedPair[] = []
  let field: keyof ImportedPair | undefined
  let pair: ImportedPair | undefined
  for (const line of text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)) {
    const match = labels.exec(line)
    if (!match) {
      if (pair && field) pair[field] += '\n' + line
      else if (line.trim()) throw new Error('请从「问：」开始，每个角色另起一行。')
      continue
    }
    const [prefix, question, answer] = match
    const body = line.slice(prefix.length)
    if (question) {
      if (pairs.length === 10) throw new Error('一次最多导入 10 题，请分批粘贴。')
      if (field === 'question') throw new Error('第 ' + pairs.length + ' 题缺少「答：」。')
      pair = { question: body, answer: '' }
      field = 'question'
      pairs.push(pair)
    } else if (answer) {
      if (!pair || field !== 'question') throw new Error('每个「答：」之前应有一个对应的「问：」。')
      pair.answer = body
      field = 'answer'
    } else {
      if (!pair || field !== 'answer') throw new Error('请将每题的「参考：」放在对应回答之后。')
      pair.reference = body
      field = 'reference'
    }
  }
  if (!pairs.length) throw new Error('请粘贴问答后再核对。')
  if (field === 'question') throw new Error('第 ' + pairs.length + ' 题缺少「答：」。')
  return pairs
}
