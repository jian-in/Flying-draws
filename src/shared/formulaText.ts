// 读画布时把推导链每一步的 LaTeX 还原成「公式本体 + 依据」。
// 桥接的 add_derivation（src/bridge/derivation.ts）写出的格式是：
//   [\phantom{第一步等号左边}]本体[\qquad\textcolor{#868e96}{\small\text{（依据）}}][验算标记]
// phantom 只为对齐等号，依据外壳只为排版，原样读给代理既占 token 又难读。
// 桥接不能依赖 shared，所以格式在两边各写一份，由 test/derivation.test.ts 保证一致。

const WHY_PREFIX = '\\qquad\\textcolor{#868e96}{\\small\\text{（'
const WHY_SUFFIX = '）}}'
const CHECK_SUFFIX = '\\qquad\\textcolor{#e03131}{\\small\\text{（验算存疑）}}'

/** 从 start 处的「{」开始，找到与它配对的「}」的下标；不配对返回 -1。跳过 \{ \} 这类转义。 */
function matchingBrace(s: string, start: number): number {
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// 依据里的纯文字转义还原（$…$ 里的公式原样保留）
const TEXT_UNESCAPES: [string, string][] = [
  ['\\textbackslash{}', '\\'],
  ['\\textasciicircum{}', '^'],
  ['\\textasciitilde{}', '~'],
  ['\\{', '{'],
  ['\\}', '}'],
  ['\\#', '#'],
  ['\\%', '%'],
  ['\\&', '&'],
  ['\\_', '_'],
  ['\\$', '$']
]

function unescapeWhy(body: string): string {
  const parts = body.split(/(\$[^$]*\$)/)
  return parts
    .map((p) => (p.startsWith('$') && p.endsWith('$') && p.length >= 2 ? p : TEXT_UNESCAPES.reduce((acc, [from, to]) => acc.split(from).join(to), p)))
    .join('')
}

export interface FormulaText {
  /** 公式本体（去掉了对齐用的 phantom 和依据外壳） */
  latex: string
  /** 这一步的依据；不是推导链里的步骤时没有 */
  why?: string
  /** 数值采样在这一步找到了反例，需要复查 */
  derivationWarning?: '验算存疑'
}

export function readableFormula(raw: string): FormulaText {
  let latex = raw.trim()
  const marked = latex.endsWith(CHECK_SUFFIX)
  if (marked) latex = latex.slice(0, -CHECK_SUFFIX.length).trimEnd()
  let why: string | undefined
  if (latex.endsWith(WHY_SUFFIX)) {
    const at = latex.lastIndexOf(WHY_PREFIX)
    if (at >= 0) {
      // 外壳从 \textcolor 的「{」开始必须一直配对到结尾，才确认是桥接写的依据
      const open = at + '\\qquad\\textcolor{#868e96}'.length
      if (matchingBrace(latex, open) === latex.length - 1) {
        why = unescapeWhy(latex.slice(at + WHY_PREFIX.length, latex.length - WHY_SUFFIX.length))
        latex = latex.slice(0, at).trimEnd()
      }
    }
  }
  if (latex.startsWith('\\phantom{')) {
    const close = matchingBrace(latex, '\\phantom'.length)
    if (close > 0 && close < latex.length - 1) latex = latex.slice(close + 1).trimStart()
  }
  return { latex, ...(why === undefined ? {} : { why }), ...(marked ? { derivationWarning: '验算存疑' } : {}) }
}
