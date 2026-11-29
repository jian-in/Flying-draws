export type Inline = string | { kind: 'code'; text: string }
  | { kind: 'math'; tex: string; display: boolean }
  | { kind: 'strong' | 'em'; children: Inline[] }
  | { kind: 'link'; href: string; children: Inline[] }

type Align = 'left' | 'center' | 'right'
export type Block =
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'heading'; level: number; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'math'; tex: string }
  | { kind: 'rule' }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { kind: 'table'; align: Align[]; header: Inline[][]; rows: Inline[][][] }

// 行内公式沿用 Pandoc 的判定：开头的 $ 右边、结尾的 $ 左边都不能是空白，结尾的 $ 后面不能紧跟数字，
// 这样「$5 和 $10」这类金额不会被当成公式。
const DOLLAR_MATH = /\$(?![\s$])((?:\\[\s\S]|[^\\$])+?)(?<!\s)\$(?!\d)/.source
const tokens = new RegExp([
  /(?<!`)(`+)(?!`)([^`\n]+?)\1(?!`)/.source,
  /\*\*(?!\s)(.+?)\*\*/.source,
  // 斜体只能整段包住公式，不能从公式中间截断（$a*b$ 里的星号不是斜体标记）
  /\*(?![\s*])((?:[^*\n$]|\$[^$\n]*\$|\$(?![^$\n]*\$))+?)\*/.source,
  /\[([^\[\]\n]+)\]\(([^\s()]*(?:\([^()\s]*\)[^\s()]*)*)\)/.source,
  /\$\$((?:\\[\s\S]|[^\\$])+?)\$\$/.source,
  /\\\[([\s\S]+?)\\\]/.source,
  /\\\(([\s\S]+?)\\\)/.source,
  DOLLAR_MATH,
  /\\\$/.source
].join('|'), 'g')

// 输出仅含固定种类的节点和文本。URL 由 URL 解析器检查后才进入 link 节点；公式只交给 KaTeX 排版。
function inline(text: string, depth = 0): Inline[] {
  if (depth >= 12) return [text]
  const parts: Inline[] = []
  let end = 0
  for (const m of text.matchAll(tokens)) {
    if (m.index > end) parts.push(text.slice(end, m.index))
    if (m[1]) parts.push({ kind: 'code', text: m[2] })
    else if (m[3] || m[4]) parts.push({ kind: m[3] ? 'strong' : 'em', children: inline(m[3] ?? m[4], depth + 1) })
    else if (m[7] || m[8]) parts.push(math(m[7] ?? m[8], true, m[0]))
    else if (m[9] || m[10]) parts.push(math(m[9] ?? m[10], false, m[0]))
    else if (m[0] === '\\$') parts.push('$')
    else {
      let href: string | undefined
      if (/^https?:\/\//i.test(m[6])) {
        try { href = new URL(m[6]).href } catch { /* 地址未输完，保留原文 */ }
      }
      parts.push(href ? { kind: 'link', href, children: inline(m[5], depth + 1) } : m[0])
    }
    end = m.index + m[0].length
  }
  if (end < text.length) parts.push(text.slice(end))
  return parts
}

function math(tex: string, display: boolean, raw: string): Inline {
  const body = tex.trim()
  return body ? { kind: 'math', tex: body, display } : raw
}

// 代码跨度和行内公式中的竖线（如 $|x|$）、转义竖线都是单元格内容。
const cellTokens = /\\\||\x60+|\$(?![\s$])(?:\\[^\n`]|[^\\$\n`])+?(?<!\s)\$(?!\d)|\\\([^\n`]+?\\\)|[^\\|`$]+|./g

function cells(line: string): string[] {
  const result = ['']
  let fence = 0
  let boundary = false
  for (const [token] of line.trim().matchAll(cellTokens)) {
    boundary = token === '|' && !fence
    if (boundary) result.push('')
    else {
      if (token.startsWith('`') && (!fence || fence === token.length)) fence = fence ? 0 : token.length
      result[result.length - 1] += token === '\\|' && !fence ? '|' : token
    }
  }
  if (boundary) result.pop()
  if (line.trimStart().startsWith('|')) result.shift()
  return result.map(s => s.trim())
}

const marker = /^( *)([-+*]|\d+[.)])\s+(.*)$/
const fence = /^ {0,3}(`{3,})[^`]*$/
const heading = /^ {0,3}(#{1,6})(?:\s+|$)(.*)$/
const rule = /^ {0,3}-{3,}\s*$/
const quote = /^ {0,3}> ?/

function tableAlign(header: string, divider = ''): Align[] | undefined {
  if (!header.includes('|') || !divider.includes('-') || !/^[\s|:-]+$/.test(divider)) return
  const columns = cells(divider)
  if (columns.length !== cells(header).length || !columns.length || !columns.every(c => /^:?-+:?$/.test(c))) return
  return columns.map(c => c.endsWith(':') ? c.startsWith(':') ? 'center' : 'right' : 'left')
}

const mathOpen = /^ {0,3}(\$\$|\\\[)(.*)$/

// 以 $$ 或 \[ 开头的行到收尾的 $$ 或 \] 是公式块，收尾符后面不能再有文字，中间不能有空行。
// 还没闭合（流式输出没写完）时不算公式块，先按普通文字显示。
function mathBlock(lines: string[], start: number): { tex: string; end: number } | undefined {
  const open = lines[start].match(mathOpen)
  if (!open) return
  const close = open[1] === '$$' ? '$$' : '\\]'
  const body: string[] = []
  for (let j = start; j < lines.length; j++) {
    const line = j === start ? open[2] : lines[j]
    if (j > start && !line.trim()) return
    const at = line.indexOf(close)
    if (at < 0) { body.push(line); continue }
    if (line.slice(at + close.length).trim()) return
    body.push(line.slice(0, at))
    const tex = body.join('\n').trim()
    return tex ? { tex, end: j + 1 } : undefined
  }
}

function parseLines(lines: string[], depth: number): Block[] {
  if (depth >= 16) return [{ kind: 'paragraph', children: [lines.join('\n')] }]
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i++]
    if (!line.trim()) continue
    const opening = line.match(fence)
    const title = line.match(heading)
    const list = line.match(marker)
    const align = tableAlign(line, lines[i])
    const formula = opening ? undefined : mathBlock(lines, i - 1)
    if (opening) {
      const start = i
      const close = new RegExp('^ {0,3}`{' + opening[1].length + ',}\\s*$')
      while (i < lines.length && !close.test(lines[i])) i++
      blocks.push({ kind: 'code', text: lines.slice(start, i).join('\n') })
      if (i < lines.length) i++
    } else if (formula) {
      blocks.push({ kind: 'math', tex: formula.tex })
      i = formula.end
    } else if (title) blocks.push({ kind: 'heading', level: title[1].length, children: inline(title[2]) })
    else if (rule.test(line)) blocks.push({ kind: 'rule' })
    else if (quote.test(line)) {
      const body = [line.replace(quote, '')]
      while (i < lines.length && quote.test(lines[i])) body.push(lines[i++].replace(quote, ''))
      blocks.push({ kind: 'quote', blocks: parseLines(body, depth + 1) })
    } else if (list) {
      const ordered = /^\d/.test(list[2])
      const items: Block[][] = []
      let item = list
      while (true) {
        const body = [item[3]]
        const indent = item[0].length - item[3].length
        while (i < lines.length && lines[i].startsWith(' '.repeat(indent))) body.push(lines[i++].slice(indent))
        items.push(parseLines(body, depth + 1))
        const next = lines[i]?.match(marker)
        if (!next || next[1] !== list[1] || /^\d/.test(next[2]) !== ordered) break
        item = next
        i++
      }
      blocks.push({ kind: 'list', ordered, start: ordered ? Number.parseInt(list[2], 10) : 1, items })
    } else if (align) {
      i++ // 对齐行
      const rows: Inline[][][] = []
      while (i < lines.length && lines[i].includes('|') && !heading.test(lines[i]) && !fence.test(lines[i]) && !quote.test(lines[i]) && !marker.test(lines[i])) {
        const row = cells(lines[i++])
        rows.push(align.map((_, col) => inline(row[col] ?? '')))
      }
      blocks.push({ kind: 'table', align, header: cells(line).map(s => inline(s)), rows })
    } else {
      const body = [line]
      while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i])
        && !marker.test(lines[i]) && !quote.test(lines[i]) && !rule.test(lines[i]) && !tableAlign(lines[i], lines[i + 1])
        && !mathBlock(lines, i)) body.push(lines[i++])
      blocks.push({ kind: 'paragraph', children: inline(body.join('\n')) })
    }
  }
  return blocks
}

export function parseMarkdown(text: string): Block[] {
  return parseLines(text.replace(/\r\n?/g, '\n').split('\n'), 0)
}
