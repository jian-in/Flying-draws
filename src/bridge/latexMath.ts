// 把 LaTeX 式子读成能代入求值的函数，给推导验算和函数图像用。
// LaTeX 能排版的范围比这里能安全求值的大得多：读法有歧义、写法不认识的一律返回 null，不猜。
import { accumulate, binomial, bounded, differentiate, extended, factorial, integrate, limitAt, type Fn } from './numeric.js'
import { adjugate, determinant, identity, map, multiply, power as matrixPower, rank, transpose, type Matrix } from './matrix.js'

export type Values = Readonly<Record<string, number>>
export type Evaluate = (values: Values, logBase: number) => number
export interface Grid {
  rows: number
  cols: number
  at: (values: Values, logBase: number) => Matrix
  /** 写成 {ccc|c} 的增广矩阵，只会做行变换 */
  augmented?: boolean
}
/** 一个数，或者一个矩阵 */
export type Part = Evaluate | Grid

/** 式子里的一个不定积分。求值时拿 values[name] 当它的值 */
export interface Antiderivative {
  name: string
  integrand: Evaluate
  variable: string
}

export interface Expression {
  value: Part
  variables: ReadonlySet<string>
  /** 只能取正整数的变量 */
  integers: ReadonlySet<string>
  /** 用到了数值极限、导数、积分或无穷级数，比较时放宽容差 */
  approximate: boolean
  /** \lim 的哑变量。后面的步骤可能省略极限号，又直接写它 */
  limits: ReadonlySet<string>
  /** 有没写底数的 \log，按 e 和 10 两种读法都要算 */
  logs: boolean
  antiderivatives: readonly Antiderivative[]
  /** 整个式子就是一个导数、不定积分或行列式，或者用到了前面给出的矩阵和函数：「它 = 某式」是在陈述结果，不是待解的方程 */
  claim: boolean
  /** 用到了前面给出的矩阵，或者给出的函数的导数：里面的任意常数已经定了；两边都是的话，也可能是在列方程 */
  given: boolean
  /** 小数可能是四舍五入来的，由此带来的相对误差 */
  rounding: number
  /** 有两个以上没给出的大写字母：可能是不能交换次序的矩阵 */
  abstract: boolean
}

/** 前面的步骤写过的定义：A=矩阵、f(x)=…、y=… */
export interface Known {
  matrices: Map<string, Expression>
  functions: Map<string, Definition>
}
export interface Definition {
  parameter: string
  body: Expression
  /** 写的是 y=…，不是 y(x)=… */
  bare: boolean
}

export type Link = '=' | 'row'
export interface Line {
  /** 以等号或箭头开头时第一段是空的 */
  parts: string[][]
  /** links[k] 连着 parts[k] 和 parts[k + 1]；row 是矩阵的初等变换 */
  links: Link[]
  /** 写在等号、箭头上方和式子后面的说明，公式部分放在 $…$ 里 */
  note: string
  /** 同一行里逗号后面的其他等式：f(1)=-1,\ f(-1)=3 */
  others: Line[]
}

const MAX_LENGTH = 4_000
const MAX_TOKENS = 480
const SPACING = new Set(['\\,', '\\!', '\\;', '\\:', '\\ ', '\\quad', '\\qquad', '\\enspace', '~'])
const RELATION = /^(?:[<>≠≮≯≤≥≰≱≪≫≈≉≡≢≃≅∼∝→←↔⇒⇐⇔⟹⟺]|\\(?:lt|gt|n?(?:le|ge)(?:q(?:slant|q)?)?|ll|gg|lesssim|gtrsim|nless|ngtr|ne|neq|not|approx|sim|simeq|equiv|cong|propto|asymp|to|mapsto|gets|leadsto|iff|implies|impliedby|in|notin|[A-Za-z]*[Aa]rrow))$/
const ARROWS = new Set(['\\to', '\\rightarrow', '\\longrightarrow', '→'])
// \evalbegin … \evalbar 是 \left. … \right|_a^b 换成的记号：代入上下限相减
const CLOSE = new Map([
  ['(', ')'], ['[', ']'], ['{', '}'], ['\\{', '\\}'], ['\\lvert', '\\rvert'], ['\\evalbegin', '\\evalbar'],
  ['\\matrix', '\\endmatrix'], ['\\augmented', '\\endmatrix'], ['\\vmatrix', '\\endvmatrix']
])
const CLOSING = new Set([...CLOSE.values()].filter((token) => token !== '\\evalbar'))
const TEXT = /^\\(?:text|mbox|textrm|textbf)\s*\{/
const TOKEN = /\\(?:text|mbox|textrm|textbf|mathrm|operatorname)\s*\{[^{}]*\}|\\(?:Delta|vec)\s+[a-z]|\\[A-Za-z]+|\\[^\r\n]|(?:\d+(?:\.\d+)?|\.\d+)|\S/g
const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/
const VARIABLE = /^(?:[A-Za-z]|\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|kappa|lambda|mu|nu|xi|rho|sigma|tau|phi|varphi|chi|psi|omega|Delta|Lambda|Phi|Psi|Omega|(?:Delta|vec) [a-z]))$/
const FRACTIONS = new Set(['\\frac', '\\dfrac', '\\tfrac', '\\cfrac'])
const BINOMIALS = new Set(['\\binom', '\\dbinom', '\\tbinom'])
const NAMED_FUNCTIONS: Readonly<Record<string, Fn>> = {
  '\\sin': Math.sin, '\\cos': Math.cos, '\\tan': Math.tan,
  '\\cot': (x) => 1 / Math.tan(x), '\\sec': (x) => 1 / Math.cos(x), '\\csc': (x) => 1 / Math.sin(x),
  '\\arcsin': Math.asin, '\\arccos': Math.acos, '\\arctan': Math.atan,
  '\\sinh': Math.sinh, '\\cosh': Math.cosh, '\\tanh': Math.tanh,
  '\\ln': Math.log, '\\lg': Math.log10, '\\exp': Math.exp
}
const PREFIXES = new Set(['\\lim', '\\sum', '\\prod', '\\int', '\\sqrt', '\\pi', '\\det', ...FRACTIONS, ...BINOMIALS, ...Object.keys(NAMED_FUNCTIONS), '\\log'])
/** 总是取正整数的字母：随机代入小数会把 \cos n\pi=(-1)^n 这类对的式子当成错的 */
const INTEGER_NAME = /^[ijkmnN]$/
/** 常当因变量的字母。对 x 求导、取极限时不能把它们当成常数 */
const DEPENDENT = /^[yzuvw]$/
/** 常当参数的字母。求导、代入上下限时，有别的字母就不会是对它 */
const PARAMETER = /^(?:[abcglA-Z]|\\(?:alpha|beta|lambda|mu|sigma|omega))(?:_|$)/

/** 一个式子求导、代入时是对哪个变量。\cos nx 里的 n 是整数，ax^2 里的 a 是参数，都不会是它。看不出来时是空的 */
export function mainVariable(names: Iterable<string>, integers: ReadonlySet<string>): string {
  let candidates = [...names]
  for (const unlikely of [(name: string) => integers.has(name), (name: string) => PARAMETER.test(name)]) {
    const rest = candidates.filter((name) => !unlikely(name))
    if (rest.length) candidates = rest
  }
  return candidates.length === 1 ? candidates[0] : ''
}

const isVariable = (token: string): boolean => VARIABLE.test(token)
const isFunction = (token: string): boolean => token === '\\log' || Object.hasOwn(NAMED_FUNCTIONS, token)
const startsFactor = (token: string): boolean => isVariable(token) || CLOSE.has(token) || PREFIXES.has(token)
const isMatrix = (token: string): boolean => token === '\\matrix' || token === '\\augmented'
export const isGrid = (part: Part): part is Grid => typeof part !== 'function'

function tokenize(latex: string): string[] {
  // 粗体的小写拉丁字母是向量，留着不认：当成数的话 a×b 就等于 b×a 了
  const greek = String.raw`\\(?:alpha|beta|gamma|eta|xi|lambda|mu|theta|sigma)`
  return (latex
    .replace(/\\(?:displaystyle|textstyle|limits|nolimits|boxed|cancel|bcancel|xcancel|hline)(?![A-Za-z])/g, ' ')
    .replace(/\\(?:text)?color\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:mathrm|operatorname|text)\s*\{\s*(sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|ln|lg|log|exp|lim|det)\s*\}/g, '\\$1 ')
    .replace(/\\(?:mathrm|operatorname)\s*\{\s*(?:r|R|rank|Rank)\s*\}/g, ' r ')
    .replace(new RegExp(String.raw`\\(?:mathrm|operatorname|mathit|text)\s*\{\s*([A-Za-z]|${greek})\s*\}`, 'g'), ' $1 ')
    .replace(new RegExp(String.raw`\\(?:mathbf|boldsymbol|bm)\s*(?:\{\s*([A-Z]|${greek})\s*\}|\s([A-Z])|(${greek}))`, 'g'), ' $1$2$3 ')
    .replace(/\\mathrm\s*\{\s*d\s*([A-Za-z])\s*\}/g, ' d $1 ')
    .replace(/\{\s*\\rm\s+([A-Za-z])\s*\}/g, ' $1 ')
    .replace(/\\mathrm\s+([A-Za-z])/g, ' $1 ')
    .replace(/\\vec\s*\{\s*([a-z])\s*\}/g, '\\vec $1 ')
    .replace(/\\(?:\||[lr]?Vert(?![A-Za-z]))/g, '|')
    .replace(/\^\s*\{\s*((?:\\prime\s*)+)\}|\^\s*\\prime(?![A-Za-z])/g, (_, many?: string) => "'".repeat(many ? many.split('\\prime').length - 1 : 1))
    .replace(/\\\\\s*\[\s*-?[\d.]+\s*(?:pt|em|ex|mm|cm|px)\s*\]/g, '\\\\ ')
    .replace(/\\begin\s*\{\s*array\s*\}\s*\{([^{}]*)\}/g, (_, columns: string) => (columns.includes('|') ? ' \\augmented ' : ' \\matrix '))
    .replace(/\\begin\s*\{\s*vmatrix\*?\s*\}/g, ' \\vmatrix ')
    .replace(/\\end\s*\{\s*vmatrix\*?\s*\}/g, ' \\endvmatrix ')
    .replace(/\\begin\s*\{\s*(?:[pbB]|small)?matrix(?:\s*\}|\*\s*\}(?:\s*\[[lcr]\])?)/g, ' \\matrix ')
    .replace(/\\end\s*\{\s*(?:(?:[pbB]|small)?matrix\*?|array)\s*\}/g, ' \\endmatrix ')
    .replace(/\\left\s*\./g, ' \\evalbegin ')
    .replace(/\\(?:right|bigr?|Bigr?|biggr?|Biggr?)\s*(?:\||\\vert(?![A-Za-z]))\s*(?=_)/g, ' \\evalbar ')
    .replace(/\\(?:left|bigl|Bigl|biggl|Biggl)\s*(?:\||\\(?:lvert|vert)(?![A-Za-z]))/g, '\\lvert ')
    .replace(/\\(?:right|bigr|Bigr|biggr|Biggr)\s*(?:\||\\(?:rvert|vert)(?![A-Za-z]))/g, '\\rvert ')
    .replace(/\\(?:left|right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*(?=[()[\]]|\\[{}])/g, '')
    .replaceAll('−', '-').replaceAll('π', '\\pi ').replaceAll('∞', '\\infty ')
    .replaceAll('（', '(').replaceAll('）', ')').replaceAll('，', ',').replaceAll('；', ';').replaceAll('＝', '=')
    .replace(/(?:(?<!\\)[.,;]|[\s。、])+$/, '')
    .match(TOKEN) ?? []).filter((token) => !SPACING.has(token)).map((token) => token.replace(/^\\(Delta|vec)\s+/, '\\$1 '))
}

function closeOf(tokens: readonly string[], open: number): number {
  const closes: string[] = []
  for (let j = open; j < tokens.length; j++) {
    const close = CLOSE.get(tokens[j])
    if (close) closes.push(close)
    else if (tokens[j] === closes.at(-1)) {
      closes.pop()
      if (!closes.length) return j
    }
  }
  throw new Error('未配对的公式分隔符')
}

/** 括号外面的 token 在哪几个位置 */
function outside(tokens: readonly string[], from: number, to: number, wanted: (token: string, at: number) => boolean): number[] {
  const found: number[] = []
  for (let j = from, depth = 0; j < to; j++) {
    if (CLOSE.has(tokens[j])) depth++
    else if (CLOSING.has(tokens[j]) || (tokens[j] === '\\evalbar' && depth > 0)) depth--
    else if (!depth && wanted(tokens[j], j)) found.push(j)
  }
  return found
}

/** 从第 i 个记号起是不是一个等号或变换箭头，包括 \xrightarrow{…}、\overset{…}{=} 这类带说明的写法 */
function relationAt(tokens: readonly string[], i: number): { link: Link; note: string; end: number } | null {
  const token = tokens[i]
  if (token === '=') return { link: '=', note: '', end: i }
  if (ARROWS.has(token)) return { link: 'row', note: '', end: i }
  if (token === '\\sim') return { link: 'row', note: '', end: i }
  const written = (open: number): { note: string; end: number } => {
    const end = closeOf(tokens, open)
    return { note: `$${tokens.slice(open + 1, end).join(' ')}$`, end }
  }
  if (token === '\\xrightarrow' || token === '\\xlongequal') {
    const below = tokens[i + 1] === '[' ? written(i + 1) : { note: '', end: i }
    if (tokens[below.end + 1] !== '{') return null
    const above = written(below.end + 1)
    return { link: token === '\\xrightarrow' ? 'row' : '=', note: `${above.note} ${below.note}`, end: above.end }
  }
  if ((token === '\\overset' || token === '\\stackrel' || token === '\\underset') && tokens[i + 1] === '{') {
    const above = written(i + 1)
    const braced = tokens[above.end + 1] === '{'
    const inner = relationAt(tokens, above.end + (braced ? 2 : 1))
    if (!inner || (braced && tokens[inner.end + 1] !== '}')) return null
    return { link: inner.link, note: `${above.note} ${inner.note}`, end: inner.end + (braced ? 1 : 0) }
  }
  return null
}

/** 把一行按等号和变换箭头拆开。不等式、约等号、环境这些读不了的返回 null */
export function readLine(latex: string): Line | null {
  if (latex.length > MAX_LENGTH) return null
  const tokens = tokenize(latex)
  if (tokens.length > MAX_TOKENS) return null
  // 逗号和文字把一行隔成几句；打头的文字（\text{原式}=…）留在句子里
  const sentences: string[][] = [[]]
  const notes: string[] = []
  const separates = (token: string, at: number): boolean => token === ',' || token === ';' || (at > 0 && TEXT.test(token))
  let from = 0
  for (const at of [...outside(tokens, 0, tokens.length, separates), tokens.length]) {
    sentences.at(-1)!.push(...tokens.slice(from, at))
    if (at < tokens.length && TEXT.test(tokens[at])) notes.push(tokens[at])
    sentences.push([])
    from = at + 1
  }
  if (notes.some((text) => /[或且]/.test(text))) return null
  const [first, ...rest] = sentences
  const line = split(first)
  if (!line) return null
  for (const sentence of rest) {
    if (!sentence.length) continue
    const other = split(sentence)
    if (other && other.parts.length > 1 && other.parts[0].length) line.others.push(other)
    else notes.push(`$${sentence.join(' ')}$`)
  }
  return { ...line, note: [line.note, ...notes].filter(Boolean).join(' ') }
}

function split(tokens: readonly string[]): Line | null {
  const parts: string[][] = [[]]
  const links: Link[] = []
  const notes: string[] = []
  const closes: string[] = []
  try {
    for (let i = 0; i < tokens.length; i++) {
      let token = tokens[i]
      if (token === '|' || token === '\\vert') token = closes.at(-1) === '\\rvert' ? '\\rvert' : tokens[i + 1] === '_' ? '\\evalbar' : '\\lvert'
      if (!closes.length) {
        const relation = relationAt(tokens, i)
        if (relation) {
          links.push(relation.link)
          notes.push(relation.note)
          parts.push([])
          i = relation.end
          continue
        }
        if (RELATION.test(token) || token === '&' || token === '\\\\' || token === '\\begin') return null
      }
      const close = CLOSE.get(token)
      if (close) closes.push(close)
      else if (token === '\\evalbar') {
        // 没有 \left. 配对的 \Big|_a^b 作用在它前面的那一项上
        if (closes.at(-1) === token) closes.pop()
      } else if (CLOSING.has(token) && closes.pop() !== token) return null
      parts.at(-1)!.push(token)
    }
  } catch {
    return null
  }
  return closes.length ? null : { parts, links, note: notes.filter((note) => note && note !== '$$').join(' '), others: [] }
}

const OPERATORS = new Set(['+', '-', '*', '\\cdot', '\\times', '\\div'])
/** 手写太长会折到下一行：上一行末尾悬着运算符，或者下一行用运算符打头。减号打头的也可能是新的式子，只算 maybe */
export function wraps(line: Line | null, next: Line | null | undefined): '' | 'yes' | 'maybe' {
  const [last, first] = [line?.parts.at(-1)?.at(-1) ?? '', next?.parts[0][0] ?? '']
  if (!last || !first) return ''
  if (OPERATORS.has(last)) return 'yes'
  return first === '-' ? 'maybe' : OPERATORS.has(first) ? 'yes' : ''
}

/** 等号左边是不是在给一个名字下定义：A、y、x_1、f(x) */
export function nameOf(tokens: readonly string[]): { name: string; parameter?: string } | null {
  const [, name, parameter] = /^((?:[A-Za-z]|\\[a-z]+|\\vec [a-z])(?:_(?:\w|\{\w+\}))?)(?:\(([A-Za-z])\))?$/.exec(tokens.join('')) ?? []
  if (!name || !isVariable(tokens[0]) || name === 'e' || parameter === 'e') return null
  return { name: name.replace(/[{}]/g, ''), parameter }
}

/** 一段文字里的变量名，不管式子读不读得懂 */
export const lettersIn = (latex: string): Set<string> => new Set(tokenize(latex).filter((token) => isVariable(token) && token !== 'e' && token !== 'd'))

/** \frac{x\,dx}{1+x^2} 换成 \frac{x}{1+x^2}\,dx，好让积分号找到它的 dx */
function differentialsLast(source: readonly string[]): string[] {
  const tokens = [...source]
  for (let j = Math.max(0, tokens.indexOf('\\int')); j < tokens.length; j++) {
    if (!FRACTIONS.has(tokens[j]) || tokens[j + 1] !== '{') continue
    const close = closeOf(tokens, j + 1)
    if (tokens[close + 1] !== '{' || tokens[close + 2] === 'd') continue
    const end = closeOf(tokens, close + 1)
    const [at] = outside(tokens, j + 2, close, (token, k) => token === 'd' && k + 1 < close && startsFactor(tokens[k + 1]))
    if (at === undefined || startsFactor(tokens[end + 1] ?? '')) continue
    const top = at > j + 2 ? tokens.slice(j + 2, at) : ['1']
    tokens.splice(j, end - j + 1, tokens[j], '{', ...top, '}', ...tokens.slice(close + 1, end + 1), ...tokens.slice(at, close))
  }
  return tokens
}

const along = (f: Evaluate, name: string, values: Values, base: number): Fn => {
  const scope: Record<string, number> = { ...values }
  return (t) => {
    scope[name] = t
    return f(scope, base)
  }
}

/** 这里只能是一个数。1×1 的矩阵就当成数 */
function scalar(part: Part): Evaluate {
  if (!isGrid(part)) return part
  if (part.rows !== 1 || part.cols !== 1) throw new Error('这里不能是矩阵')
  return (values, base) => part.at(values, base)[0][0]
}
const square = (part: Part): Grid => {
  if (!isGrid(part) || part.rows !== part.cols) throw new Error('这里要的是方阵')
  return part
}
const det = (part: Part): Evaluate => {
  const grid = square(part)
  return (values, base) => bounded(determinant(grid.at(values, base)))
}

function add(a: Part, b: Part): Part {
  if (!isGrid(a) || !isGrid(b)) {
    const [left, right] = [scalar(a), scalar(b)]
    return (values, base) => bounded(left(values, base) + right(values, base))
  }
  if (a.rows !== b.rows || a.cols !== b.cols) throw new Error('行数列数不一样的矩阵不能相加')
  return {
    rows: a.rows,
    cols: a.cols,
    at: (values, base) => {
      const other = b.at(values, base)
      return map(a.at(values, base), (v, i, j) => v + other[i][j])
    }
  }
}

function times(a: Part, b: Part, operator = ''): Part {
  if (isGrid(a) && isGrid(b)) {
    const row = a.rows === 1 && b.rows === 1 && a.cols === b.cols && a.cols > 1
    // 坐标写成 (1,2,3) 的向量：点乘是数量积，叉乘是向量积
    if (row && operator === '\\cdot') return (values, base) => multiply(a.at(values, base), transpose(b.at(values, base)))[0][0]
    if (row && operator === '\\times' && a.cols === 3) {
      return {
        rows: 1,
        cols: 3,
        at: (values, base) => {
          const [[p, q, r]] = a.at(values, base)
          const [[x, y, z]] = b.at(values, base)
          return [[q * z - r * y, r * x - p * z, p * y - q * x]]
        }
      }
    }
    if (a.cols !== b.rows) throw new Error('行数列数对不上的矩阵不能相乘')
    return { rows: a.rows, cols: b.cols, at: (values, base) => multiply(a.at(values, base), b.at(values, base)) }
  }
  if (isGrid(a)) return times(b, a)
  if (!isGrid(b)) return (values, base) => extended(a(values, base) * b(values, base))
  return {
    ...b,
    at: (values, base) => {
      const factor = a(values, base)
      return map(b.at(values, base), (v) => factor * v)
    }
  }
}

const negate = (part: Part): Part => (isGrid(part) ? times(() => -1, part) : (values, base) => -part(values, base))

const NOTHING: Known = { matrices: new Map(), functions: new Map() }

export function parseExpression(source: readonly string[], known: Known = NOTHING): Expression | null {
  if (!source.length) return null
  let tokens: string[] = []
  // 变量按出现次序记。求和、积分、极限和代入上下限会把自己的哑变量从这里划掉
  const seen: string[] = []
  const bound = new Set<string>()
  const integers = new Set<string>()
  const limits = new Set<string>()
  const antiderivatives: Antiderivative[] = []
  const stops: number[] = []
  /** 正在读的极限、积分是对哪些变量的。里面的 y 要换成前面给出的 y=… */
  const running: string[] = []
  let approximate = false
  let logs = false
  let claim = false
  let given = false
  let rounding = 0
  let i = 0

  const stop = (): number => stops.at(-1) ?? tokens.length
  const peek = (): string => (i < stop() ? tokens[i] : '')
  const take = (token: string): boolean => {
    if (peek() !== token) return false
    i++
    return true
  }
  const expect = (token: string): void => {
    if (!take(token)) throw new Error('式子没写完整')
  }
  const freeSince = (mark: number): Set<string> => new Set(seen.slice(mark).filter(Boolean))
  const bind = (mark: number, name: string): void => {
    for (let j = mark; j < seen.length; j++) {
      if (seen[j] === name) seen[j] = ''
      else if (seen[j].split('_')[1]?.includes(name)) throw new Error('a_k 这种通项不知道是多少')
    }
    bound.add(name)
  }
  const only = (names: Set<string>): string => {
    const name = mainVariable(names, integers)
    if (!name) throw new Error('看不出是对哪个变量')
    return name
  }
  const within = <T>(end: number, parse: () => T): T => {
    stops.push(end)
    const value = parse()
    stops.pop()
    if (i !== end) throw new Error('式子没读完')
    return value
  }
  const over = (name: string, parse: () => Part): Evaluate => {
    running.push(name)
    const body = scalar(parse())
    running.pop()
    return body
  }
  const variable = (name: string): Evaluate => {
    seen.push(name)
    if (INTEGER_NAME.test(name)) integers.add(name)
    return (values) => values[name]
  }
  /** 整个式子就是从 start 读到这里的这一项 */
  const states = (start: number): void => {
    if (start === 0 && i === tokens.length) claim = true
  }

  /** x、x_1、a_{11}：下标算名字的一部分 */
  function symbolAt(j: number): { name: string; end: number } {
    if (tokens[j + 1] !== '_') return { name: tokens[j], end: j + 1 }
    const braced = tokens[j + 2] === '{'
    const end = braced ? closeOf(tokens, j + 2) : j + 3
    const index = tokens.slice(braced ? j + 3 : j + 2, end)
    if (!index.length || !index.every((t) => isVariable(t) || (NUMBER.test(t) && (braced || t.length === 1)) || (braced && /^[+\-,]$/.test(t)))) throw new Error('看不懂的下标')
    return { name: `${tokens[j]}_${index.join('')}`, end: braced ? end + 1 : end }
  }

  function number(token: string): Evaluate {
    const value = bounded(Number(token))
    const decimals = token.split('.')[1]?.length ?? 0
    if (value && (decimals > 2 || (decimals === 2 && tokens.length <= 2))) rounding += (0.51 * Math.pow(10, -decimals)) / value
    return () => value
  }

  /** 上下标和根号里的内容。没有花括号又不止一位数的（x^12）有歧义 */
  function single(): Evaluate {
    const token = peek()
    if (token === '{') return scalar(group('{'))
    if (FRACTIONS.has(token)) return scalar(atom())
    i++
    if (NUMBER.test(token) && token.length === 1) return number(token)
    if (token === 'e') return () => Math.E
    if (token === '\\pi') return () => Math.PI
    if (token === '\\infty') return () => Infinity
    if (!isVariable(token)) throw new Error('这里需要花括号')
    return variable(token)
  }

  /** \frac12、\log_28、\int_0^15x：没有花括号时只管后面一个字符 */
  function oneCharacter(): Evaluate {
    const token = peek()
    if (!/^\d{2,}$/.test(token)) return single()
    // \int_0^10x 排出来是上限 1，可多半是漏了花括号
    if (token[1] === '0') throw new Error('上下标可能漏了花括号')
    tokens[i] = token.slice(1)
    return number(token[0])
  }

  function group(open: string): Part {
    const mark = seen.length
    const close = closeOf(tokens, i++)
    const inner = open === '(' ? tuple(close) : open === '{' ? choice(close) : within(close, sum)
    i = close + 1
    // \left. F \right|_a^b 和 [F]_a^b：牛顿-莱布尼茨代入
    if (open === '\\evalbegin' || (open === '[' && peek() === '_')) return substitution(scalar(inner), mark)
    if (open !== '\\lvert') return inner
    if (isGrid(inner)) {
      if (inner.rows > 1 && inner.cols > 1) return det(inner)
      return (values, base) => Math.hypot(...inner.at(values, base).flat())
    }
    if ([...freeSince(mark)].some((name) => /^[A-Z]/.test(name))) throw new Error('可能是没给出的矩阵的行列式')
    return (values, base) => Math.abs(inner(values, base))
  }

  /** (1,2,3) 是行向量，(\xi_1,\xi_2) 是列向量拼成的矩阵，没有逗号就是普通括号 */
  function tuple(close: number): Part {
    const commas = outside(tokens, i, close, (token) => token === ',')
    if (!commas.length) return within(close, sum)
    const cells = [...commas, close].map((end) => {
      const cell = within(end, sum)
      i = end + 1
      return cell
    })
    const columns = cells.filter(isGrid)
    if (!columns.length) {
      const row = cells.map(scalar)
      return { rows: 1, cols: row.length, at: (values, base) => [row.map((cell) => cell(values, base))] }
    }
    // P=(\xi_1,\xi_2)、(A,E)：并排拼起来
    const [{ rows }] = columns
    if (columns.length < cells.length || rows < 2 || columns.some((column) => column.rows !== rows)) throw new Error('拼不起来的矩阵')
    return {
      rows,
      cols: columns.reduce((total, { cols }) => total + cols, 0),
      at: (values, base) => {
        const blocks = columns.map((column) => column.at(values, base))
        return blocks[0].map((_, r) => blocks.flatMap((block) => block[r]))
      }
    }
  }

  function choice(close: number): Part {
    const [middle] = outside(tokens, i, close, (token) => token === '\\choose')
    if (middle === undefined) return within(close, sum)
    const mark = seen.length
    const n = scalar(within(middle, sum))
    i = middle + 1
    return combination(n, scalar(within(close, sum)), mark)
  }

  function combination(n: Evaluate, k: Evaluate, mark: number): Evaluate {
    for (const name of freeSince(mark)) integers.add(name)
    return (values, base) => binomial(n(values, base), k(values, base))
  }

  function grid(): Grid {
    const open = tokens[i]
    const close = closeOf(tokens, i++)
    const last = tokens[close - 1] === '\\\\' ? close - 1 : close
    const rows: Evaluate[][] = [[]]
    for (const end of [...outside(tokens, i, last, (token) => token === '&' || token === '\\\\'), last]) {
      // 空着的格子就是 0，三角矩阵和对角矩阵常这么写
      rows.at(-1)!.push(i === end ? () => 0 : scalar(within(end, sum)))
      i = end + 1
      if (tokens[end] === '\\\\' && end < last) rows.push([])
    }
    i = close + 1
    const cols = rows[0].length
    if (rows.some((row) => row.length !== cols)) throw new Error('矩阵每行的个数不一样')
    return { rows: rows.length, cols, at: (values, base) => rows.map((row) => row.map((cell) => cell(values, base))), augmented: open === '\\augmented' }
  }

  function bounds(): [lower: Evaluate, upper: Evaluate] {
    const below = take('_')
    if (!below) expect('^')
    const first = oneCharacter()
    expect(below ? '^' : '_')
    const second = oneCharacter()
    return below ? [first, second] : [second, first]
  }

  /** F|_a^b、F|_{x=a}^{x=b} 和 F|_{x=a} */
  function substitution(inner: Evaluate, mark: number): Evaluate {
    const names = freeSince(mark)
    const edge = seen.length
    let name = ''
    const edgeValue = (): Evaluate => {
      if (tokens[i] !== '{' || tokens[i + 2] !== '=') return oneCharacter()
      const close = closeOf(tokens, i)
      name = tokens[i + 1]
      i += 3
      const value = scalar(within(close, sum))
      i = close + 1
      return value
    }
    expect('_')
    const lower = edgeValue()
    const upper = take('^') ? edgeValue() : null
    // 代入的是哪个变量没写明时，它不会出现在上下限里
    name ||= only(new Set([...names].filter((n) => !freeSince(edge).has(n))))
    if (!names.has(name)) throw new Error('代入的变量不在式子里')
    for (let j = mark; j < edge; j++) if (seen[j] === name) seen[j] = ''
    bound.add(name)
    if (!upper) return (values, base) => along(inner, name, values, base)(lower(values, base))
    approximate = true
    return (values, base) => {
      const f = along(inner, name, values, base)
      const [a, b] = [lower(values, base), upper(values, base)]
      // 反常积分的端点代不进去，取极限
      const at = (x: number, side: number): number => {
        const value = Number.isFinite(x) ? f(x) : NaN
        return Number.isFinite(value) ? value : limitAt(f, x, side)
      }
      return extended(at(b, Math.sign(a - b)) - at(a, Math.sign(b - a)))
    }
  }

  // 和这个积分号配对的 dx。里层的积分号各自先用掉一个
  function differential(): number {
    let pending = 1
    const [end] = outside(tokens, i, stop(), (token, j) => {
      if (token === '\\int') pending++
      return token === 'd' && j + 1 < stop() && startsFactor(tokens[j + 1]) && --pending === 0
    })
    if (end === undefined) throw new Error('积分缺少 dx')
    return end
  }

  function integral(start: number): Evaluate {
    const range = peek() === '_' || peek() === '^' ? bounds() : null
    const mark = seen.length
    const end = differential()
    let body: Evaluate = end === i ? () => 1 : over(tokens[end + 1], () => within(end, sum))
    i = end + 1
    let name: string
    if (isVariable(peek()) && peek() !== 'e' && tokens[i + 1] !== '^') {
      ;({ name, end: i } = symbolAt(i))
    } else {
      // 凑微分：\int x\,d(e^x)、\int\ln x\,d\ln x，上下限还是原来变量的
      const at = seen.length
      const inner = scalar(power())
      name = only(freeSince(at))
      const outer = body
      body = (values, base) => bounded(outer(values, base) * differentiate(along(inner, name, values, base), values[name], 1))
    }
    approximate = true
    if (!range) {
      const id = `∫${antiderivatives.length}`
      variable(name)
      antiderivatives.push({ name: id, integrand: body, variable: name })
      states(start)
      return (values) => values[id]
    }
    // \int_0^1 dx\int_0^x xy\,dy：后面紧跟的积分在里层
    if (peek() === '\\int') body = scalar(times(body, integral(i++)))
    bind(mark, name)
    const [lower, upper] = range
    return (values, base) => integrate(along(body, name, values, base), lower(values, base), upper(values, base))
  }

  function series(product_: boolean): Evaluate {
    expect('_')
    if (peek() !== '{') throw new Error('求和下标')
    const close = closeOf(tokens, i)
    const { name, end } = symbolAt(i + 1)
    if (!isVariable(tokens[i + 1]) || tokens[end] !== '=') throw new Error('求和下标')
    i = end + 1
    const edge = seen.length
    const lower = scalar(within(close, sum))
    i = close + 1
    expect('^')
    const from = i
    const upper = single()
    if (tokens.slice(from, i).includes('\\infty')) approximate = true
    for (const v of freeSince(edge)) integers.add(v)
    const mark = seen.length
    const body = scalar(product())
    bind(mark, name)
    return (values, base) => accumulate(along(body, name, values, base), lower(values, base), upper(values, base), product_)
  }

  function limitOf(): Evaluate {
    expect('_')
    if (peek() !== '{') throw new Error('极限写法')
    const close = closeOf(tokens, i)
    const { name, end } = symbolAt(i + 1)
    if (!isVariable(tokens[i + 1]) || !ARROWS.has(tokens[end])) throw new Error('极限写法')
    i = end + 1
    const written = tokens.slice(i, close)
    const suffix = /(?:\^ (?:\{ )?([+-])(?: \})?|(?<=.)([+-]))$/.exec(written.join(' '))
    const side = suffix ? (`${suffix[1] ?? ''}${suffix[2] ?? ''}` === '+' ? 1 : -1) : 0
    const target = scalar(within(close - (suffix ? suffix[0].trim().split(' ').length : 0), sum))
    i = close + 1
    const mark = seen.length
    const body = over(name, product)
    // 曲线上的 y 随 x 变，取极限时不能当成常数
    if ([...freeSince(mark)].some((free) => DEPENDENT.test(free) && free !== name)) throw new Error('y 多半是 x 的函数')
    bind(mark, name)
    limits.add(name)
    approximate = true
    const steps = INTEGER_NAME.test(name)
    const bothEnds = written.join('') === '\\infty' && !steps
    return (values, base) => {
      const f = along(body, name, values, base)
      const to = target(values, base)
      const value = limitAt(f, to, side)
      // x→∞ 包括正负两头，不一样就是极限不存在；负的那头没有定义时只看正的
      if (bothEnds && Number.isFinite(f(-1e3))) return Math.abs(limitAt(f, -Infinity, 0) - value) <= 1e-6 * Math.max(1, Math.abs(value)) ? value : NaN
      // 数列取的点都是偶数项，再看一眼奇数项
      if (steps && Math.abs(f(40961) - value) > 1e-2 * Math.max(1, Math.abs(value))) return NaN
      return value
    }
  }

  // \frac{d}{dx}(…)、\frac{d(…)}{dx}、\frac{\partial^2}{\partial x\partial y}(…)。\frac{dy}{dx} 要先知道 y 是什么
  function derivative(start: number): Evaluate | null {
    const sign = tokens[i + 1]
    const top = closeOf(tokens, i)
    if ((sign !== 'd' && sign !== '\\partial') || tokens[top + 1] !== '{' || tokens[top + 2] !== sign) return null
    const bottom = closeOf(tokens, top + 1)
    const orderAt = (j: number): { order: number; end: number } => {
      if (tokens[j] !== '^') return { order: 1, end: j }
      const braced = tokens[j + 1] === '{'
      return { order: Number(tokens[braced ? j + 2 : j + 1]), end: j + (braced ? 4 : 2) }
    }
    const by: [name: string, order: number][] = []
    for (let j = top + 2; j < bottom;) {
      if (tokens[j] !== sign || !isVariable(tokens[j + 1] ?? '')) throw new Error('导数写法')
      const { order, end } = orderAt(j + 2)
      by.push([tokens[j + 1], order])
      j = end
    }
    const { order, end } = orderAt(i + 2)
    if (by.reduce((sum_, [, n]) => sum_ + n, 0) !== order || by.some(([, n]) => n !== 1 && n !== 2) || order > 3) throw new Error('导数阶数')
    const mark = seen.length
    i = end
    let operand: Evaluate
    if (end < top) {
      operand = scalar(within(top, sum))
      i = bottom + 1
    } else {
      i = bottom + 1
      const grouped = CLOSE.has(peek())
      operand = argument()
      if (startsFactor(peek()) && !(grouped && !CLOSE.has(peek()))) throw new Error('看不出求导求到哪里为止')
    }
    const names = freeSince(mark)
    if (by.some(([name]) => !names.has(name))) throw new Error('求导对象里没有自变量')
    if (sign === 'd' && [...names].some((name) => DEPENDENT.test(name) && name !== by[0][0])) throw new Error('y 多半是 x 的函数')
    approximate = true
    states(start)
    return by.reduceRight<Evaluate>((f, [name, n]) => (values, base) => differentiate(along(f, name, values, base), values[name], n as 1 | 2), operand)
  }

  /** 用上前面给的定义时，里面的字母也跟着带进来 */
  const bring = (body: Expression, except = ''): void => {
    for (const name of body.variables) if (name !== except) variable(name)
    for (const name of body.integers) integers.add(name)
    approximate ||= body.approximate
    logs ||= body.logs
  }

  /** 前面写过 f(x)=…、y=…，就能算 f(1)、f'(x)、y' */
  function application({ parameter, body, bare }: Definition): Evaluate {
    let order = 0
    while (take("'")) order++
    if (order > 2) throw new Error('只验到二阶导数')
    if (order && bare && parameter !== 'x' && known.functions.has('x')) throw new Error('参数方程的 y 撇是对 x 求导')
    if (order && [...body.variables].some((name) => DEPENDENT.test(name) && name !== parameter)) throw new Error('y=ux 里的 u 多半也随 x 变')
    // f(1)=a+b+c、f(2x)=4x^2 是在陈述结果；f(a)=a 可能是方程
    const evaluated = peek() === '(' && !(isVariable(tokens[i + 1]) && symbolAt(i + 1).end === closeOf(tokens, i))
    const at = peek() === '(' ? scalar(group('(')) : variable(parameter)
    if (order || evaluated) claim = given = true
    bring(body, parameter)
    approximate ||= order > 0
    const f = scalar(body.value)
    return (values, base) => {
      const curve = along(f, parameter, values, base)
      const x = at(values, base)
      return order ? differentiate(curve, x, order as 1 | 2) : curve(x)
    }
  }

  /**
   * 字母后面紧跟括号：x(x+1) 是乘法，f(x+1) 是函数值，光看字形分不清。
   * 括号里又出现这个字母，或者是个和式而字母又不常当函数名，才当成乘法。
   */
  function multiplies(name: string, open: number): boolean {
    const close = closeOf(tokens, open)
    const inner = tokens.slice(open + 1, close)
    const letter = name.split('_')[0]
    if (letter === 'd') return false
    // k_1(1,-1,0)^T 是数乘向量，f(x,y) 是函数值
    if (inner.includes(',')) return /^(?:[abcklmnt]|\\(?:lambda|mu))$/.test(letter) && tokens[close + 1] === '^'
    if (inner.includes(letter)) return true
    if (/^(?:[fghoFGHPEDNBLTUO]|\\(?:phi|varphi|psi|rho|Phi|Psi))$/.test(letter)) return false
    if (/^[kmn]$/.test(letter)) return true
    if (/^[pqA-Z]$/.test(letter) && inner.some((token) => /^[xyt]$/.test(token))) return false
    return outside(tokens, open + 1, close, (token, j) => j > open + 1 && (token === '+' || token === '-')).length > 0
  }

  /** C_5^2、C_n^k、A_5^2。C_1、C_2 也常是积分常数：上标比下标大，或者有单独出现的，就都当成普通字母 */
  function counting(start: number): Evaluate | null {
    const letter = tokens[start]
    if (!/^[CAP]$/.test(letter) || known.matrices.has(symbolAt(start).name)) return null
    const pattern = (j: number): boolean => {
      const low = symbolAt(j).name.slice(2)
      const at = symbolAt(j).end
      if (tokens[at] !== '^') return false
      const high = tokens[at + 1] === '{' ? tokens.slice(at + 2, closeOf(tokens, at + 1)).join('') : tokens[at + 1]
      if (/^\d+$/.test(low)) return /^\d+$/.test(high) && Number(low) >= 2 && Number(low) >= Number(high)
      return letter === 'C' && /[nmN]/.test(low) && /^[\dnmkrijlN+-]+$/.test(high)
    }
    if (tokens[start + 1] !== '_' || !tokens.every((token, j) => token !== letter || tokens[j + 1] !== '_' || pattern(j))) return null
    const mark = seen.length
    i = start + 2
    const n = single()
    expect('^')
    const k = single()
    if (letter === 'C') return combination(n, k, mark)
    const choose = combination(n, k, mark)
    return (values, base) => bounded(choose(values, base) * factorial(k(values, base)))
  }

  function letter(start: number): Part {
    const counted = counting(start)
    if (counted) return counted
    const { name, end } = symbolAt(start)
    i = end
    const matrix = known.matrices.get(name)
    if (!matrix && name.startsWith('\\vec')) throw new Error('没给出坐标的向量')
    if (matrix) {
      claim = given = true
      bring(matrix)
      return matrix.value
    }
    if (unit && (name === 'E' || name === 'I')) return { rows: unit, cols: unit, at: () => identity(unit) }
    const next = peek()
    // 积分号外面的 dx 整个当一个符号
    if (name === 'd' && isVariable(next) && next !== 'e') {
      i++
      return variable(`d${next}`)
    }
    const definition = known.functions.get(name)
    if (definition && !running.includes(name)) {
      const called = next === "'" || (next === '(' && !(definition.bare && multiplies(name, i)))
      if (called || replaced(name) || (definition.bare && running.includes(definition.parameter))) return application(definition)
    }
    if (next === "'") throw new Error('不知道是什么函数的导数')
    if (/^[rR]$/.test(name) && next === '(' && hasMatrix(i, closeOf(tokens, i))) {
      const inner = group('(')
      if (!isGrid(inner)) throw new Error('秩的对象不是矩阵')
      return (values, base) => rank(inner.at(values, base))
    }
    if ((next === '(' || next === '[') && !multiplies(name, i)) throw new Error('分不清是函数值还是乘法')
    return variable(name)
  }

  function atom(): Part {
    const token = peek()
    const start = i
    if (isMatrix(token)) return grid()
    if (token === '\\vmatrix') {
      const value = det(grid())
      states(start)
      return value
    }
    if (CLOSE.has(token)) return group(token)
    if (!token) throw new Error('式子没写完整')
    i++
    if (NUMBER.test(token)) return number(token)
    if (token === '\\pi') return () => Math.PI
    if (token === '\\infty') return () => Infinity
    if (token === 'e' && peek() !== '_') return () => Math.E
    if (token === '\\int') return integral(start)
    if (token === '\\sum' || token === '\\prod') return series(token === '\\prod')
    if (token === '\\lim') return limitOf()
    if (token === '\\det') return det(atom())
    if (FRACTIONS.has(token)) {
      const rate = peek() === '{' ? derivative(start) : null
      if (rate) return rate
      const top = oneCharacter()
      const bottom = oneCharacter()
      return (values, base) => bounded(top(values, base) / bottom(values, base))
    }
    if (BINOMIALS.has(token)) {
      const mark = seen.length
      const n = oneCharacter()
      return combination(n, oneCharacter(), mark)
    }
    if (token === '\\sqrt') {
      const index = peek() === '[' ? scalar(group('[')) : () => 2
      const radicand = single()
      return (values, base) => {
        const n = index(values, base)
        const value = radicand(values, base)
        if (!Number.isSafeInteger(n) || n <= 0) return NaN
        return bounded(value < 0 && n % 2 === 1 ? -Math.pow(-value, 1 / n) : Math.pow(value, 1 / n))
      }
    }
    if (isFunction(token)) return named(token)
    if (isVariable(token)) return letter(start)
    throw new Error('未识别的公式符号')
  }

  function named(token: string): Evaluate {
    const given = token === '\\log' && take('_') ? oneCharacter() : null
    if (token === '\\log' && !given) logs = true
    const raisedTo = take('^')
    // \sin^{-1}x 可能是反函数
    if (raisedTo && tokens.slice(i, i + 4).join('') === '{-1}') throw new Error('分不清是反函数还是倒数')
    const exponent = raisedTo ? single() : null
    const of = argument()
    return (values, base) => {
      const x = of(values, base)
      const logBase = given ? given(values, base) : base
      if (!(logBase > 0) || logBase === 1) return NaN
      const f = bounded(token === '\\log' ? Math.log(x) / Math.log(logBase) : NAMED_FUNCTIONS[token](x))
      return exponent ? bounded(Math.pow(f, exponent(values, base))) : f
    }
  }

  /** 函数名后面没写括号时，管到哪里为止 */
  function argument(): Evaluate {
    const open = peek()
    if (CLOSE.has(open)) {
      const value = scalar(group(open))
      // \ln(1+x)^{\frac1x} 的乘方可能在对数里面，也可能在外面
      if (peek() === '^') throw new Error('分不清乘方在函数里面还是外面')
      return value
    }
    const mark = seen.length
    let value = scalar(power())
    // \sin 2x、\cos nx、\sin n\pi x、\sin\frac{n\pi}{l}x：打头的是系数，后面紧跟的字母都在里面
    const coefficient = NUMBER.test(open) || open === '\\pi' || /^(?:[a-dk-np-q]|\\(?:omega|lambda|mu))$/.test(open) ||
      (FRACTIONS.has(open) && ![...freeSince(mark)].some((name) => /^(?:[xytuvrsz]|\\(?:theta|varphi|phi|alpha|beta))/.test(name)))
    const letterNext = (): boolean => (isVariable(peek()) && peek() !== 'e') || peek() === '\\pi'
    let absorbed = false
    while (coefficient && letterNext()) {
      value = scalar(times(value, power()))
      absorbed = true
    }
    // \sin xy、\ln 2(x+1) 有两种读法
    if (letterNext() || (coefficient && !absorbed && startsFactor(peek()) && !isFunction(peek()))) throw new Error('函数的乘积参数需要括号')
    // \sin x/x 除的是 \sin x，\sin\pi/2 除的是 \pi：除数里又有自变量或是另一个函数时才分得清
    if (peek() === '/' && !isFunction(tokens[i + 1])) {
      const names = freeSince(mark)
      const divisor = tokens.slice(i + 1, CLOSE.has(tokens[i + 1]) ? closeOf(tokens, i + 1) : i + 2)
      if (!divisor.some((token) => names.has(token))) throw new Error('分不清除号管到哪里')
    }
    return value
  }

  function raised(left: Part, start: number): Part {
    const braced = tokens[i] === '{' && tokens[i + 2] === '}'
    const above = tokens[braced ? i + 1 : i]
    const transposed = above === 'T' || above === '\\top'
    if (isGrid(left)) {
      if (transposed || above === '*' || above === '\\ast') {
        i += braced ? 3 : 1
        if (transposed) return { rows: left.cols, cols: left.rows, at: (values, base) => transpose(left.at(values, base)) }
        return { ...square(left), at: (values, base) => adjugate(left.at(values, base)) }
      }
      const mark = seen.length
      const exponent = single()
      for (const name of freeSince(mark)) integers.add(name)
      return { ...square(left), at: (values, base) => matrixPower(left.at(values, base), exponent(values, base)) }
    }
    if (take('\\circ')) return (values, base) => (left(values, base) * Math.PI) / 180
    if (transposed && isVariable(tokens[start]) && tokens[start] !== 'e') throw new Error('没给出的矩阵的转置')
    const exponent = single()
    // f^2(x) 是函数值的平方
    if (peek() === '(' && /^(?:[fghFGH]|\\(?:phi|varphi|psi|Phi))$/.test(tokens[start])) throw new Error('分不清是函数值还是乘法')
    return (values, base) => {
      const value = left(values, base)
      return Number.isFinite(value) ? bounded(Math.pow(value, exponent(values, base))) : NaN
    }
  }

  function power(): Part {
    const start = i
    const mark = seen.length
    let left = atom()
    for (;;) {
      if (peek() === "'") {
        // (…)' 才知道是对谁求导；f'(x)、y' 要先知道 f、y 是什么
        if (!CLOSE.has(tokens[start]) || tokens[start] === '\\evalbegin' || isGrid(left)) throw new Error('不知道是什么函数的导数')
        let order = 0
        while (take("'")) order++
        if (order > 2) throw new Error('只验到二阶导数')
        const name = only(freeSince(mark))
        const inner = left
        approximate = true
        left = (values, base) => differentiate(along(inner, name, values, base), values[name], order as 1 | 2)
        states(start)
      } else if (take('!')) {
        const step = take('!') ? 2 : 1
        for (const name of freeSince(mark)) integers.add(name)
        const inner = scalar(left)
        left = (values, base) => factorial(inner(values, base), step)
      } else break
    }
    return take('^') ? raised(left, start) : left
  }

  function signed(): Part {
    if (take('+')) return signed()
    return take('-') ? negate(signed()) : power()
  }

  function product(): Part {
    const mark = seen.length
    let left = signed()
    for (;;) {
      // \Big|_a^b 作用在整个乘积项上：-\cos x\Big|_0^\pi 是 -\cos\pi-(-\cos 0)
      if (take('\\evalbar')) {
        left = substitution(scalar(left), mark)
        continue
      }
      const explicit = ['*', '/', '\\cdot', '\\times', '\\div'].includes(peek()) ? tokens[i++] : ''
      // n2^n 是 n 乘 2^n
      const numeral = NUMBER.test(peek()) && tokens[i + 1] === '^' && !NUMBER.test(tokens[i - 1])
      if (!explicit && !numeral && !startsFactor(peek())) return left
      // 2\frac13 可能是带分数
      const [, top, bottom] = explicit || tokens[i - 2] === '^' ? [] : /^\d+\\[dt]?frac\{?(\d+?)\}?\{?(\d+)\}?/.exec(tokens.slice(i - 1, i + 7).join('')) ?? []
      if (Number(top) < Number(bottom)) throw new Error('分不清是带分数还是乘法')
      const right = explicit ? signed() : power()
      if (explicit === '/' || explicit === '\\div') {
        if (startsFactor(peek())) throw new Error('除号后连续相乘有歧义')
        const [top, bottom] = [left, scalar(right)]
        left = isGrid(top) ? times((values, base) => 1 / bottom(values, base), top) : (values, base) => bounded(top(values, base) / bottom(values, base))
      } else left = times(left, right, explicit)
    }
  }

  function sum(): Part {
    let left = product()
    while (peek() === '+' || peek() === '-') left = add(left, tokens[i++] === '+' ? product() : negate(product()))
    return left
  }

  const hasMatrix = (from: number, to: number): boolean =>
    tokens.slice(from, to).some((token, k) => isMatrix(token) || (isVariable(token) && known.matrices.has(symbolAt(from + k).name)))
  /** 写了 y' 或 dy/dx 的式子里，y 也换成它的定义；别处的 y 可能只是个字母 */
  const replaced = (name: string): boolean => {
    const text = tokens.join(' ')
    return text.includes(`${name} '`) || ['d', 'd ^ 2', 'd ^ { 2 }', '\\partial', '\\partial ^ 2', '\\partial ^ { 2 }'].some((sign) => text.includes(`{ ${sign} ${name} }`))
  }

  let unit = 0
  try {
    tokens = differentialsLast(source)
    // E、I 当单位矩阵：阶数从式子里别的方阵看出来
    const sizes = new Set<number>()
    for (let j = 0; j < tokens.length; j++) {
      const matrix = isVariable(tokens[j]) ? known.matrices.get(symbolAt(j).name)?.value : undefined
      if (matrix && isGrid(matrix) && matrix.rows === matrix.cols) sizes.add(matrix.rows)
      if (!isMatrix(tokens[j])) continue
      const close = closeOf(tokens, j)
      const rows = outside(tokens, j + 1, close, (token, k) => token === '\\\\' && k < close - 1).length + 1
      const cells = outside(tokens, j + 1, close, (token) => token === '&').length / rows + 1
      if (rows === cells) sizes.add(rows)
    }
    if (sizes.size === 1) unit = [...sizes][0]
    const value = sum()
    if (i !== tokens.length) return null
    const variables = freeSince(0)
    // 同一个字母既当哑变量又当自由变量（\lim_{x\to0} x^2 + 2x），读法有歧义
    if ([...bound].some((name) => variables.has(name))) return null
    // 没有被求和占用的 i、j 多半是虚数单位
    if (variables.has('i') || variables.has('j')) return null
    const capitals = [...variables].filter((name) => /^(?:[ABD-JLMOPQUW-Z]|\\Lambda)/.test(name))
    if (capitals.length > 1 && capitals.some((name) => name === 'E' || name === 'I')) return null
    // 和给出的矩阵混在一起的大写字母多半也是矩阵，不能当成数约掉
    if (capitals.length && hasMatrix(0, tokens.length)) return null
    return { value, variables, integers, approximate, limits, logs, antiderivatives, claim, given, rounding, abstract: capitals.length > 1 }
  } catch {
    return null
  }
}

/** 式子在一组取值下的所有元素，数就是一个元素 */
export const valuesOf = (part: Part, values: Values, base: number): number[] => (isGrid(part) ? part.at(values, base).flat() : [part(values, base)])
export const sizeOf = (part: Part): string => (isGrid(part) ? `${part.rows}×${part.cols}` : '1×1')
