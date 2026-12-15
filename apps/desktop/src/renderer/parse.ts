/// <reference types="vite/client" />
import { splitText, type Section } from '../shared/document'

export async function parseFile(file: File) {
  if (file.size > 50_000_000) throw new Error('请选择 50 MB 以内的文件')
  if (/\.(txt|md|markdown)$/i.test(file.name)) return splitText(await file.text())
  if (!/\.pdf$/i.test(file.name)) throw new Error('支持 TXT、Markdown 和文本 PDF')
  const pdfjs = await import('pdfjs-dist')
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default
  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) })
  task.onPassword = () => { void task.destroy() }
  const sections: Section[] = []
  try {
    const pdf = await task.promise
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index)
      const content = await page.getTextContent()
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('')
      sections.push(...splitText(text, index))
      page.cleanup()
    }
    return sections
  } catch {
    throw new Error('无法读取 PDF，请检查文件是否损坏或加密')
  } finally {
    await task.destroy()
  }
}
