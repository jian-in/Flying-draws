// 只给推导找数值反例。LaTeX 能排版的范围比这里能安全求值的范围大得多。
// 极限、导数、定积分和有限求和用数值方法算：自估误差不够小就当成算不出，宁可不验也不误报。

export interface EqualityMismatch {
  values: Record<string, number>
  left: number
  right: number
}

type Values = Readonly<Record<string, number>>
type Evaluate = (values: Values, logBase: number) => number
interface Indefinite {
  integrand: Evaluate
  variable: string
  variables: ReadonlySet<string>
}
interface Expression {
  evaluate: Evaluate
  variables: ReadonlySet<string>
  /** 只能取正整数的变量：求和上下限和阶乘里出现的变量 */
  integers: ReadonlySet<string>
  /** 用到了数值极限、导数或积分，比较时放宽容差 */
  approximate: boolean
  /** 含 \lim。另一边可能是省略了极限号的中间式 */
  limit: boolean
  /** 整个式子就是一个不定积分：拿另一边求导和被积函数比 */
  indefinite?: Indefinite
}

const MAX_STEP_LENGTH = 2_000
const MAX_TOKENS = 240
const MAX_MAGNITUDE = 1e8
const EXACT_TOLERANCE = 1e-8
const APPROXIMATE_TOLERANCE = 2e-6
// 数值极限和导数的自估误差超过它，就当成算不出来
const NUMERIC_ACCURACY = 1e-7
const MAX_SUM_TERMS = 20_000
const MAX_INTEGRAL_EVALUATIONS = 8_000
const RELATION = /^(?:[<>≠≮≯≤≥≰≱≪≫≈≉≡≢≃≅∼∝→←↔⇒⇐⇔⟹⟺]|\\(?:lt|gt|n?(?:le|ge)(?:q(?:slant|q)?)?|ll|gg|lesssim|gtrsim|nless|ngtr|ne|neq|not|approx|sim|simeq|equiv|cong|propto|asymp|to|mapsto|gets|leadsto|iff|implies|impliedby|[A-Za-z]*[Aa]rrow))$/
const SPACING = new Set(['\\,', '\\!', '\\;', '\\:', '\\ ', '\\quad', '\\qquad'])
// \evalbegin … \evalbar 是 \left. … \right|_a^b 换成的记号：代入上下限相减
const CLOSE = new Map([['(', ')'], ['[', ']'], ['{', '}'], ['\\lvert', '\\rvert'], ['\\evalbegin', '\\evalbar']])
const CLOSING = new Set([')', ']', '}', '\\rvert'])
const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/
const VARIABLE = /^(?:[A-Za-z]|\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|eta|theta|kappa|lambda|mu|nu|rho|sigma|tau|phi|varphi|psi|omega))$/
const ARROWS = new Set(['\\to', '\\rightarrow', '\\longrightarrow', '→'])
const BINDERS = new Set(['\\lim', '\\sum', '\\prod', '\\int'])
const NAMED_FUNCTIONS: Readonly<Record<string, (x: number) => number>> = {
  '\\sin': Math.sin, '\\cos': Math.cos, '\\tan': Math.tan,
  '\\cot': (x) => 1 / Math.tan(x), '\\sec': (x) => 1 / Math.cos(x), '\\csc': (x) => 1 / Math.sin(x),
  '\\arcsin': Math.asin, '\\arccos': Math.acos, '\\arctan': Math.atan,
  '\\ln': Math.log, '\\lg': Math.log10, '\\exp': Math.exp
}
const SUBSTITUTION_REASON = /代入|带入|换元|令|假设|当.+时|\b(?:substitut\w*|assum\w*)\b/i
const LIMIT_REASON = /极限|趋于|洛必达|等价无穷小|泰勒|麦克劳林|\blimit\b/i
const isFunction = (token: string): boolean => token === '\\log' || Object.hasOwn(NAMED_FUNCTIONS, token)
const isFraction = (token: string): boolean => /^(?:\\frac|\\dfrac|\\tfrac)$/.test(token)
const implicitFactor = (token: string): boolean =>
  VARIABLE.test(token) || token === '\\pi' || token === '\\sqrt' || CLOSE.has(token) || isFraction(token) || isFunction(token) || BINDERS.has(token)
const bounded = (value: number): number => Math.abs(value) <= MAX_MAGNITUDE ? value : NaN

function normalize(latex: string): string {
  return latex
    .replace(/\\(?:displaystyle|textstyle|limits|nolimits)(?![A-Za-z])/g, ' ')
    .replace(/\\(?:mathrm|operatorname|mathit|text)\s*\{\s*([de])\s*\}/g, ' $1 ')
    .replace(/\\mathrm\s*\{\s*d\s*([A-Za-z])\s*\}/g, ' d $1 ')
    .replace(/\{\s*\\rm\s+([de])\s*\}/g, ' $1 ')
    .replace(/\\mathrm\s+([de])/g, ' $1 ')
    .replace(/\^\s*\{\s*((?:\\prime\s*)+)\}|\^\s*\\prime(?![A-Za-z])/g, (_, many?: string) => "'".repeat(many ? many.split('\\prime').length - 1 : 1))
    .replace(/\\left\s*\./g, ' \\evalbegin ')
    .replace(/\\(?:right|bigr?|Bigr?|biggr?|Biggr?)\s*(?:\||\\vert(?![A-Za-z]))\s*(?=_)/g, ' \\evalbar ')
    .replace(/\\(?:left|bigl|Bigl|biggl|Biggl)\s*(?:\||\\(?:lvert|vert)\b)/g, '\\lvert ')
    .replace(/\\(?:right|bigr|Bigr|biggr|Biggr)\s*(?:\||\\(?:rvert|vert)\b)/g, '\\rvert ')
    .replace(/\\(?:left|right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*(?=[()[\]])/g, '')
    .replaceAll('−', '-').replaceAll('π', '\\pi ').replaceAll('∞', '\\infty ')
}

function equalityParts(latex: string): string[][] | null {
  if (latex.length > MAX_STEP_LENGTH || /&|\\\\|\\begin\b/.test(latex)) return null
  const tokens = normalize(latex).match(/\\[A-Za-z]+|\\[^\r\n]|(?:\d+(?:\.\d+)?|\.\d+)|\S/g) ?? []
  if (tokens.length > MAX_TOKENS) return null
  const parts: string[][] = [[]]
  const closes: string[] = []
  for (let token of tokens) {
    if (SPACING.has(token)) continue
    if (token === '|') token = closes.at(-1) === '\\rvert' ? '\\rvert' : '\\lvert'
    if (closes.length === 0 && token === '=') {
      parts.push([])
      continue
    }
    if (closes.length === 0 && RELATION.test(token)) return null
    const close = CLOSE.get(token)
    if (close) closes.push(close)
    else if (token === '\\evalbar') {
      // 没有 \left. 配对的 \Big|_a^b 作用在它前面的那一项上
      if (closes.at(-1) === token) closes.pop()
    } else if (CLOSING.has(token)) {
      if (closes.pop() !== token) return null
    }
    parts.at(-1)!.push(token)
  }
  return closes.length ? null : parts
}

/** Ridders 外推：样本越来越准，取相邻外推值差得最小的那个；自估误差不够小时返回 NaN。 */
function extrapolate(sample: (level: number) => number, levels: number, factor: number): number {
  let previous: number[] = []
  let best = NaN
  let error = Infinity
  for (let level = 0; level < levels; level++) {
    const first = sample(level)
    if (!Number.isFinite(first)) break
    const row = [first]
    for (let j = 1; j <= level; j++) {
      row[j] = row[j - 1] + (row[j - 1] - previous[j - 1]) / (Math.pow(factor, j) - 1)
      const estimate = Math.max(Math.abs(row[j] - row[j - 1]), Math.abs(row[j] - previous[j - 1]))
      if (estimate <= error) {
        error = estimate
        best = row[j]
      }
    }
    if (level > 0 && Math.abs(row[level] - previous[level - 1]) >= 2 * error) break
    previous = row
  }
  return error <= NUMERIC_ACCURACY * Math.max(1, Math.abs(best)) ? best : NaN
}

function limitAt(f: (t: number) => number, target: number, side: number): number {
  if (Number.isNaN(target)) return NaN
  if (!Number.isFinite(target)) {
    const sign = target > 0 ? 1 : -1
    return extrapolate((level) => f(sign * 10 * Math.pow(2, level)), 16, 2)
  }
  const scale = 0.1 * Math.max(1, Math.abs(target))
  const approach = (direction: number): number =>
    extrapolate((level) => f(target + direction * scale / Math.pow(2, level)), 16, 2)
  if (side) return approach(side)
  const right = approach(1)
  const left = approach(-1)
  // 左右极限不相等就是极限不存在，不拿来比
  return Math.abs(right - left) <= 10 * NUMERIC_ACCURACY * Math.max(1, Math.abs(right)) ? (right + left) / 2 : NaN
}

function differentiate(f: Evaluate, values: Values, base: number, name: string, order: number): number {
  const x = values[name]
  if (!Number.isFinite(x)) return NaN
  const scope: Record<string, number> = { ...values }
  const at = (t: number): number => {
    scope[name] = t
    return f(scope, base)
  }
  const center = order === 2 ? at(x) : 0
  const step = 0.1 * Math.max(1, Math.abs(x))
  return extrapolate((level) => {
    const h = step / Math.pow(2, level)
    return order === 1 ? (at(x + h) - at(x - h)) / (2 * h) : (at(x + h) - 2 * center + at(x - h)) / (h * h)
  }, 10, 4)
}

/** 自适应 Simpson。端点或区间内取不到有限值（瑕积分）就返回 NaN。 */
function integrate(f: (t: number) => number, a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN
  if (a === b) return 0
  let evaluations = 0
  let failed = false
  const at = (t: number): number => {
    evaluations++
    const y = f(t)
    if (!Number.isFinite(y)) failed = true
    return y
  }
  const refine = (lo: number, flo: number, hi: number, fhi: number, mid: number, fmid: number, whole: number, tolerance: number, depth: number): number => {
    const left = (lo + mid) / 2
    const right = (mid + hi) / 2
    const fleft = at(left)
    const fright = at(right)
    const first = (mid - lo) / 6 * (flo + 4 * fleft + fmid)
    const second = (hi - mid) / 6 * (fmid + 4 * fright + fhi)
    const delta = first + second - whole
    if (failed || evaluations > MAX_INTEGRAL_EVALUATIONS) {
      failed = true
      return NaN
    }
    if (Math.abs(delta) <= 15 * tolerance) return first + second + delta / 15
    if (depth <= 0) {
      failed = true
      return NaN
    }
    return refine(lo, flo, mid, fmid, left, fleft, first, tolerance / 2, depth - 1) +
      refine(mid, fmid, hi, fhi, right, fright, second, tolerance / 2, depth - 1)
  }
  const pieces = 16
  const xs = Array.from({ length: pieces + 1 }, (_, p) => p === pieces ? b : a + (b - a) * p / pieces)
  const ys = xs.map(at)
  const mids = xs.slice(1).map((x, p) => (xs[p] + x) / 2)
  const ms = mids.map(at)
  if (failed) return NaN
  const wholes = ms.map((m, p) => (xs[p + 1] - xs[p]) / 6 * (ys[p] + 4 * m + ys[p + 1]))
  const tolerance = 1e-9 * Math.max(1, Math.abs(wholes.reduce((s, w) => s + w, 0))) / pieces
  let total = 0
  for (let p = 0; p < pieces && !failed; p++) {
    total += refine(xs[p], ys[p], xs[p + 1], ys[p + 1], mids[p], ms[p], wholes[p], tolerance, 20)
  }
  return failed ? NaN : bounded(total)
}

function factorial(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0 || n > 170) return NaN
  let total = 1
  for (let k = 2; k <= n; k++) total *= k
  return bounded(total)
}

function parseExpression(tokens: readonly string[]): Expression | null {
  if (!tokens.length) return null
  // 自由变量按出现次数记：求和、积分、极限和代入上下限会把它们的哑变量从这里划掉
  const counts = new Map<string, number>()
  const seen: string[] = []
  const bound = new Set<string>()
  const integers = new Set<string>()
  const stops: number[] = []
  let approximate = false
  let limit = false
  let antiderivative: (Indefinite & { start: number; end: number }) | undefined
  let i = 0
  const stop = (): number => stops.at(-1) ?? tokens.length
  const peek = (): string => (i < stop() ? tokens[i] : '')
  const take = (token: string): boolean => {
    if (peek() !== token) return false
    i++
    return true
  }
  const expect = (token: string): void => {
    if (!take(token)) throw new Error('未配对的公式分隔符')
  }
  const freeSince = (mark: number): Set<string> => new Set(seen.slice(mark).filter(Boolean))
  const bind = (mark: number, name: string): void => {
    for (let j = mark; j < seen.length; j++) {
      if (seen[j] !== name) continue
      seen[j] = ''
      counts.set(name, (counts.get(name) ?? 1) - 1)
    }
    bound.add(name)
  }
  const single = (names: Set<string>): string => {
    if (names.size !== 1) throw new Error('看不出是对哪个变量')
    return [...names][0]
  }
  const within = <T>(end: number, parse: () => T): T => {
    stops.push(end)
    try {
      const value = parse()
      if (i !== end) throw new Error('式子没读完')
      return value
    } finally {
      stops.pop()
    }
  }
  const closeOf = (open: number): number => {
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

  function group(open: string): Evaluate {
    const mark = seen.length
    // \left. 的配对竖线要留给这里，里面的乘积项不能把它当成 \Big|_a^b 吃掉
    const close = open === '\\evalbegin' ? closeOf(i) : -1
    expect(open)
    const inner = close < 0 ? sum() : within(close, sum)
    expect(CLOSE.get(open)!)
    // \left. F \right|_a^b 和 [F]_a^b：牛顿-莱布尼茨代入
    if (open === '\\evalbegin' || (open === '[' && peek() === '_')) return substitution(inner, mark)
    return open === '\\lvert' ? (values, base) => Math.abs(inner(values, base)) : inner
  }

  function scalar(token: string): Evaluate {
    if (NUMBER.test(token)) {
      const value = bounded(Number(token))
      return () => value
    }
    if (token === 'e') return () => Math.E
    if (token === '\\pi') return () => Math.PI
    if (token === '\\infty') return () => Infinity
    if (!VARIABLE.test(token)) throw new Error('未识别的公式符号')
    seen.push(token)
    counts.set(token, (counts.get(token) ?? 0) + 1)
    return (values) => values[token]
  }

  function script(): Evaluate {
    if (peek() === '{') return group('{')
    const token = tokens[i++] ?? ''
    if (NUMBER.test(token) && token.length !== 1) throw new Error('多位上下标需要花括号')
    return scalar(token)
  }

  function bounds(): [Evaluate, Evaluate] {
    if (take('_')) {
      const lower = script()
      expect('^')
      return [lower, script()]
    }
    expect('^')
    const upper = script()
    expect('_')
    return [script(), upper]
  }

  function substitution(inner: Evaluate, mark: number): Evaluate {
    const name = single(freeSince(mark))
    bind(mark, name)
    const [lower, upper] = bounds()
    return (values, base) => {
      const scope: Record<string, number> = { ...values }
      scope[name] = upper(values, base)
      const high = inner(scope, base)
      scope[name] = lower(values, base)
      return bounded(high - inner(scope, base))
    }
  }

  function argument(): Evaluate {
    if (CLOSE.has(peek())) return group(peek())
    const coefficient = NUMBER.test(peek())
    let value = power()
    // \sin 2x 是常见写法。更长的无括号乘积可能有两种解释，交给读者判断。
    if (coefficient && (VARIABLE.test(peek()) || peek() === '\\pi')) {
      const first = value
      const second = power()
      value = (values, base) => bounded(first(values, base) * second(values, base))
    }
    if (implicitFactor(peek()) && !isFunction(peek())) throw new Error('函数的乘积参数需要括号')
    return value
  }

  // 积分号后面到 dx 之前都是被积函数
  function differential(): number {
    let depth = 0
    for (let j = i; j < stop() - 1; j++) {
      const token = tokens[j]
      if (CLOSE.has(token)) depth++
      else if (CLOSING.has(token) || (token === '\\evalbar' && depth > 0)) depth--
      else if (depth === 0 && token === 'd' && VARIABLE.test(tokens[j + 1]) && tokens[j + 1] !== 'e') return j
    }
    throw new Error('积分缺少 dx')
  }

  function integral(start: number): Evaluate {
    const limits = peek() === '_' || peek() === '^' ? bounds() : null
    const end = differential()
    const name = tokens[end + 1]
    const mark = seen.length
    const integrand = within(end, sum)
    i = end + 2
    approximate = true
    if (!limits) {
      antiderivative = { integrand, variable: name, variables: freeSince(mark), start, end: i }
      return () => NaN
    }
    bind(mark, name)
    const [lower, upper] = limits
    return (values, base) => {
      const scope: Record<string, number> = { ...values }
      return integrate((t) => {
        scope[name] = t
        return integrand(scope, base)
      }, lower(values, base), upper(values, base))
    }
  }

  function series(multiply: boolean): Evaluate {
    expect('_')
    if (tokens[i] !== '{') throw new Error('求和下标')
    const close = closeOf(i)
    i++
    const name = tokens[i++] ?? ''
    if (!VARIABLE.test(name) || name === 'e') throw new Error('求和下标')
    expect('=')
    const boundsMark = seen.length
    const lower = within(close, sum)
    i = close + 1
    expect('^')
    const upper = script()
    for (const v of freeSince(boundsMark)) integers.add(v)
    const mark = seen.length
    const body = product()
    bind(mark, name)
    return (values, base) => {
      const lo = lower(values, base)
      const hi = upper(values, base)
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi - lo >= MAX_SUM_TERMS) return NaN
      const scope: Record<string, number> = { ...values }
      let total = multiply ? 1 : 0
      for (let k = lo; k <= hi; k++) {
        scope[name] = k
        const term = body(scope, base)
        total = multiply ? total * term : total + term
      }
      return bounded(total)
    }
  }

  function limitOf(): Evaluate {
    expect('_')
    if (tokens[i] !== '{') throw new Error('极限写法')
    const close = closeOf(i)
    i++
    const name = tokens[i++] ?? ''
    if (!VARIABLE.test(name) || name === 'e' || !ARROWS.has(tokens[i++] ?? '')) throw new Error('极限写法')
    let end = close
    let side = 0
    const suffix = /\^ (?:\{ )?([+-])(?: \})?$/.exec(tokens.slice(i, close).join(' '))
    if (suffix) {
      side = suffix[1] === '+' ? 1 : -1
      end = i + tokens.slice(i, close).lastIndexOf('^')
    }
    const plain = tokens.slice(i, end).join('')
    let target: Evaluate
    if (plain === '\\infty' || plain === '+\\infty') target = () => Infinity
    else if (plain === '-\\infty') target = () => -Infinity
    else target = within(end, sum)
    i = close + 1
    const mark = seen.length
    const body = product()
    bind(mark, name)
    limit = true
    approximate = true
    return (values, base) => {
      const scope: Record<string, number> = { ...values }
      return limitAt((t) => {
        scope[name] = t
        return body(scope, base)
      }, target(values, base), side)
    }
  }

  // \frac{d}{dx}(…)、\frac{d^2}{dx^2}…、\frac{d(…)}{dx}；\frac{dy}{dx} 不知道 y 是什么，不验
  function derivativeFraction(): Evaluate | null {
    const numeratorClose = closeOf(i)
    const numerator = tokens.slice(i + 1, numeratorClose)
    if (numerator[0] !== 'd' || tokens[numeratorClose + 1] !== '{') return null
    const denominatorClose = closeOf(numeratorClose + 1)
    const denominator = tokens.slice(numeratorClose + 2, denominatorClose)
    const name = denominator[1] ?? ''
    if (denominator[0] !== 'd' || !VARIABLE.test(name) || name === 'e') return null
    const orderOf = (rest: readonly string[]): number => rest.length === 0 ? 1 : ['^2', '^{2}'].includes(rest.join('')) ? 2 : 0
    const order = orderOf(denominator.slice(2))
    const numeratorOrder = orderOf(numerator.slice(1))
    let operand: Evaluate
    let mark: number
    if (numeratorOrder) {
      if (numeratorOrder !== order) throw new Error('导数阶数对不上')
      i = denominatorClose + 1
      mark = seen.length
      operand = argument()
    } else {
      if (order !== 1) throw new Error('导数写法')
      i += 2
      mark = seen.length
      operand = within(numeratorClose, sum)
      i = denominatorClose + 1
    }
    if (!freeSince(mark).has(name)) throw new Error('求导对象里没有自变量')
    approximate = true
    return (values, base) => differentiate(operand, values, base, name, order)
  }

  function atom(): Evaluate {
    const token = peek()
    if (CLOSE.has(token)) return group(token)
    const start = i
    i++
    if (token === '\\int') return integral(start)
    if (token === '\\sum' || token === '\\prod') return series(token === '\\prod')
    if (token === '\\lim') return limitOf()
    if (isFraction(token)) {
      if (peek() === '{' && tokens[i + 1] === 'd') {
        const derivative = derivativeFraction()
        if (derivative) return derivative
      }
      const left = group('{')
      const right = group('{')
      return (values, base) => bounded(left(values, base) / right(values, base))
    }
    if (token === '\\sqrt') {
      const index = peek() === '[' ? group('[') : () => 2
      const radicand = group('{')
      return (values, base) => {
        const n = index(values, base)
        const value = radicand(values, base)
        if (!Number.isSafeInteger(n) || n <= 0) return NaN
        return bounded(value < 0 && n % 2 === 1 ? -Math.pow(-value, 1 / n) : Math.pow(value, 1 / n))
      }
    }
    if (isFunction(token)) {
      const baseOfLog = token === '\\log' && take('_') ? script() : (_: unknown, base: number) => base
      const exponent = take('^') ? script() : null
      const arg = argument()
      return (values, base) => {
        const x = arg(values, base)
        const logBase = token === '\\log' ? baseOfLog(values, base) : base
        if (!(logBase > 0) || logBase === 1) return NaN
        const f = token === '\\log' ? Math.log(x) / Math.log(logBase) : NAMED_FUNCTIONS[token](x)
        if (!exponent) return bounded(f)
        const n = exponent(values, base)
        // 负的三角函数上标可能表示反函数，避免当成倒数验算。
        return Number.isSafeInteger(n) && n > 0 ? bounded(Math.pow(bounded(f), n)) : NaN
      }
    }
    // f(x) 与变量乘括号无法仅凭字形区分，需要显式乘号才能验算。
    if (VARIABLE.test(token) && token !== 'e' && (peek() === '(' || peek() === '[')) throw new Error('函数调用或隐式乘法有歧义')
    return scalar(token)
  }

  function power(): Evaluate {
    const start = i
    const mark = seen.length
    let left = atom()
    for (;;) {
      if (peek() === "'") {
        // (…)' 才知道是对谁求导；f'(x)、y' 不知道 f、y 是什么
        if (!CLOSE.has(tokens[start]) || tokens[start] === '\\evalbegin') throw new Error('不知道是什么函数的导数')
        let order = 0
        while (take("'")) order++
        if (order > 2) throw new Error('只验到二阶导数')
        const name = single(freeSince(mark))
        const inner = left
        approximate = true
        left = (values, base) => differentiate(inner, values, base, name, order)
      } else if (take('!')) {
        for (const name of freeSince(mark)) integers.add(name)
        const inner = left
        left = (values, base) => factorial(inner(values, base))
      } else break
    }
    if (!take('^')) return left
    const base_ = left
    const right = script()
    return (values, base) => {
      const value = base_(values, base)
      return Number.isFinite(value) ? bounded(Math.pow(value, right(values, base))) : NaN
    }
  }

  function signed(): Evaluate {
    if (take('+')) return signed()
    if (take('-')) {
      const expr = signed()
      return (values, base) => -expr(values, base)
    }
    return power()
  }

  function product(): Evaluate {
    const mark = seen.length
    let left = signed()
    for (;;) {
      // \Big|_a^b 作用在整个乘积项上：-\cos x\Big|_0^\pi 是 -\cos\pi-(-\cos 0)
      if (take('\\evalbar')) {
        left = substitution(left, mark)
        continue
      }
      const explicit = ['*', '/', '\\cdot', '\\times', '\\div'].includes(peek()) ? tokens[i++] : ''
      if (!explicit && !implicitFactor(peek())) return left
      const right = explicit ? signed() : power()
      const first = left
      if (explicit === '/' || explicit === '\\div') {
        if (implicitFactor(peek())) throw new Error('除号后连续相乘有歧义')
        left = (values, base) => bounded(first(values, base) / right(values, base))
      } else left = (values, base) => bounded(first(values, base) * right(values, base))
    }
  }

  function sum(): Evaluate {
    let left = product()
    while (peek() === '+' || peek() === '-') {
      const sign = tokens[i++] === '+' ? 1 : -1
      const first = left
      const right = product()
      left = (values, base) => bounded(first(values, base) + sign * right(values, base))
    }
    return left
  }

  try {
    const evaluate = sum()
    if (i !== tokens.length) return null
    const variables = new Set([...counts].filter(([, n]) => n > 0).map(([name]) => name))
    // 同一个字母既当哑变量又当自由变量（\lim_{x\to0} x^2 + 2x），读法有歧义
    if ([...bound].some((name) => variables.has(name))) return null
    const indefinite = antiderivative && antiderivative.start === 0 && antiderivative.end === tokens.length
      ? { integrand: antiderivative.integrand, variable: antiderivative.variable, variables: antiderivative.variables }
      : undefined
    return { evaluate, variables, integers, approximate, limit, indefinite }
  } catch {
    return null
  }
}

/** 两边能不能拿来比、怎么比。不定积分改成「另一边求导 = 被积函数」。 */
function comparable(left: Expression | null, right: Expression | null): [Expression, Expression] | null {
  if (!left || !right) return null
  if (left.indefinite || right.indefinite) {
    if (left.indefinite && right.indefinite) return null
    const [integral, other] = left.indefinite ? [left, right] : [right, left]
    const { integrand, variable, variables } = integral.indefinite!
    if (other.limit || other.indefinite) return null
    // 积分常数（C 之类）是另一边独有的变量，最多一个
    const constants = [...other.variables].filter((name) => name !== variable && !variables.has(name))
    if (constants.length > 1 || !other.variables.has(variable)) return null
    const rest = new Set([...other.variables].filter((name) => !constants.includes(name)))
    const evaluate: Evaluate = (values, base) =>
      differentiate(other.evaluate, constants.length ? { ...values, [constants[0]]: 0.37 } : values, base, variable, 1)
    return [
      { evaluate: integrand, variables, integers: integral.integers, approximate: true, limit: false },
      { evaluate, variables: rest, integers: other.integers, approximate: true, limit: false }
    ]
  }
  // 一边有极限号、另一边多出自由变量：多半是省略了极限号的中间式
  if (left.limit !== right.limit) {
    const [withLimit, other] = left.limit ? [left, right] : [right, left]
    if ([...other.variables].some((name) => !withLimit.variables.has(name))) return null
  }
  return [left, right]
}

type Comparison = { kind: 'mismatch'; witness: EqualityMismatch } | { kind: 'equal' | 'conditional' | 'unknown' }

function compareExpressions(left: Expression, right: Expression): Comparison {
  const unknown: Comparison = { kind: 'unknown' }
  const vars = [...(left.variables.size ? left.variables : right.variables)].sort()
  if (left.variables.size && right.variables.size &&
      (vars.length !== right.variables.size || vars.some((v) => !right.variables.has(v)))) return unknown
  const integers = new Set([...left.integers, ...right.integers])
  const tolerance = left.approximate || right.approximate ? APPROXIMATE_TOLERANCE : EXACT_TOLERANCE
  let seed = 0x243f6a88
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const ranges = [[0.18, 0.92], [1.12, 2.8], [3.1, 7.6]] as const
  const integerRanges = [4, 8, 14] as const
  const measurements = (values: Record<string, number>): EqualityMismatch[] => [Math.E, 10].flatMap((base) => {
    const a = left.evaluate(values, base)
    const b = right.evaluate(values, base)
    return Number.isFinite(a) && Number.isFinite(b) ? [{ values, left: a, right: b }] : []
  })
  const equal = (m: EqualityMismatch): boolean => Math.abs(m.left - m.right) <= tolerance * Math.max(1, Math.abs(m.left), Math.abs(m.right))
  const sample = (trial: number, signed: boolean) => {
    const [lo, hi] = ranges[trial % ranges.length]
    return Object.fromEntries(vars.map((v) => {
      if (integers.has(v)) return [v, 1 + Math.floor(random() * integerRanges[trial % integerRanges.length])]
      const magnitude = Math.round((lo + (hi - lo) * random()) * 10_000) / 10_000
      return [v, signed && (trial === 0 || random() < 0.5) ? -magnitude : magnitude]
    }))
  }

  const needed = vars.length ? 4 : 1
  let witness: EqualityMismatch | undefined
  let valid = 0
  let agreeing = 0
  let anyEqual = false
  for (let trial = 0; trial < (vars.length ? 12 : 1); trial++) {
    const results = measurements(sample(trial, false))
    if (results.some(equal)) {
      anyEqual = true
      // 两种 log 底数都能求值且都相等才算这一组验过
      if (results.length === 2 && results.every(equal)) agreeing++
      continue
    }
    // log 的默认底数可能是 e 或 10，两种读法都必须能求值且对不上。
    if (results.length !== 2) continue
    valid++
    witness ??= results[0]
  }
  // 正负取值下结论不一致时需要看题设，不能只凭正数给出通过标记。
  for (let trial = 0; vars.length && trial < 6; trial++) {
    const results = measurements(sample(trial, true))
    if (results.length !== 2) continue
    if (results.some(equal)) anyEqual = true
    else valid++
    if (anyEqual && valid) return { kind: 'conditional' }
  }
  if (anyEqual) return agreeing >= needed && !valid ? { kind: 'equal' } : unknown
  return valid >= needed && witness ? { kind: 'mismatch', witness } : unknown
}

export type StepCheck = 'mismatch' | 'verified' | 'conditional' | 'unchecked'

/**
 * 逐步验算。mismatches 每步至多一组反例；status 说明每步是验出不等、数值上验过、还是没法验。
 * 键和下标都是原始步骤的零基下标。
 */
export function verifyDerivation(steps: readonly { latex: string; why?: string }[]): { mismatches: Map<number, EqualityMismatch>; status: StepCheck[] } {
  const mismatches = new Map<number, EqualityMismatch>()
  const status: StepCheck[] = steps.map(() => 'unchecked')
  let tail: Expression | null = null
  for (const [index, step] of steps.entries()) {
    const previous = tail
    tail = null
    try {
      const parts = equalityParts(step.latex)
      if (!parts) continue
      // 单等号只验两边均为常量的算式，避免把待解方程或变量定义当成恒等式。
      const startsWithEquals = parts.length > 1 && parts[0].length === 0
      const expressions = parts.map(parseExpression)
      tail = expressions.at(-1) ?? null
      // 公式省略了取值条件、只在依据里写明时，随机点不是同一前提。
      if (step.why && SUBSTITUTION_REASON.test(step.why)) continue
      const limitReason = Boolean(step.why && LIMIT_REASON.test(step.why))
      const compare = (a: Expression | null, b: Expression | null): Comparison => {
        const pair = comparable(a, b)
        if (!pair) return { kind: 'unknown' }
        // 依据提到极限、等价无穷小这类时，中间式常省略极限号：两边都带极限号或都没有自由变量才验
        if (limitReason && !(pair[0].limit && pair[1].limit) && (pair[0].variables.size || pair[1].variables.size)) return { kind: 'unknown' }
        return compareExpressions(pair[0], pair[1])
      }
      const results: Comparison[] = []
      if (startsWithEquals) results.push(compare(previous, expressions[1]))
      else if (parts.length === 2 && expressions.every(e => e && !e.variables.size && !e.indefinite)) {
        results.push(compare(expressions[0], expressions[1]))
      }
      for (let j = startsWithEquals ? 2 : 1; parts.length > 2 && j < parts.length && results.at(-1)?.kind !== 'mismatch'; j++) {
        if (index === 0 && j === 1 && parts[0].length === 1 && VARIABLE.test(parts[0][0])) continue
        results.push(compare(expressions[j - 1], expressions[j]))
      }
      const mismatch = results.find((r) => r.kind === 'mismatch')
      if (mismatch?.kind === 'mismatch') {
        mismatches.set(index, mismatch.witness)
        status[index] = 'mismatch'
      } else if (results.some((r) => r.kind === 'conditional')) status[index] = 'conditional'
      else if (results.length && results.every((r) => r.kind === 'equal')) status[index] = 'verified'
    } catch {
      tail = null
    }
  }
  return { mismatches, status }
}

/** 每步至多返回一组反例，键是原始步骤的零基下标。 */
export function checkDerivation(steps: readonly { latex: string; why?: string }[]): Map<number, EqualityMismatch> {
  return verifyDerivation(steps).mismatches
}

/** 把单变量的 LaTeX 式子（或 y = …、f(x) = …）编译成函数，给画函数图像用。认不出或含别的变量时返回 null。 */
export function compileFunction(latex: string, variable = 'x'): ((x: number) => number) | null {
  const parts = equalityParts(latex)
  if (!parts || parts.length > 2) return null
  if (parts.length === 2 && !/^(?:[A-Za-z]|[A-Za-z]\([A-Za-z]\))$/.test(parts[0].join(''))) return null
  const expression = parseExpression(parts.at(-1)!)
  if (!expression || expression.indefinite || [...expression.variables].some((name) => name !== variable)) return null
  return (x) => expression.evaluate({ [variable]: x }, Math.E)
}
