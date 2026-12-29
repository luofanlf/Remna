import { TaskError } from '../agent/error'
import { z } from 'zod'
import type { Library } from '../shared/library'
import type { Section } from '../shared/document'
import type { ToolAccess } from '../agent/contract'

export function sectionTools(section: Section, library: Library): ToolAccess {
  const keyword = z.object({ keyword: z.string().trim().min(1).max(80) }).strict()
  const empty = z.object({}).strict()
  const allowed = [
    {
      name: 'list_decks', description: '列出已有分类名称', schema: empty,
      run: () => library.decks.slice(0, 60).map(item => item.name)
    },
    {
      name: 'read_document', description: '读本次授权的当前文档片段', schema: empty,
      run: () => section
    },
    {
      name: 'search_cards', description: '按问题关键词查询可能重复的题目', schema: keyword,
      run: (args: unknown) => {
        const query = keyword.parse(args).keyword.toLowerCase()
        return library.cards.filter(card => card.front.toLowerCase().includes(query))
          .slice(0, 8).map(card => card.front.slice(0, 200))
      }
    }
  ]
  const definitions = allowed.map(tool => ({
    type: 'function', function: {
      name: tool.name, description: tool.description,
      parameters: z.toJSONSchema(tool.schema, { target: 'draft-7' })
    }
  }))
  const seen = new Set<string>()
  function execute(name: string, raw: string) {
    const tool = allowed.find(item => item.name === name)
    if (!tool) throw new TaskError('拒绝未授权的工具')
    let args
    try {
      args = tool.schema.parse(JSON.parse(raw))
    } catch {
      throw new TaskError('工具参数无效，请重试')
    }
    const signature = name + JSON.stringify(args)
    if (seen.has(signature)) throw new TaskError('工具调用重复，请重试')
    seen.add(signature)
    return tool.run(args)
  }
  return { definitions, execute }
}
