// 只给推导找数值反例。LaTeX 能排版的范围比这里能安全求值的范围大得多。

export interface EqualityMismatch {
  values: Record<string, number>
  left: number
  right: number
}

type Evaluate = (values: Readonly<Record<string, number>>, logBase: number) => number
type Expression = { evaluate: Evaluate; variables: ReadonlySet<string> }

const MAX_STEP_LENGTH = 2_000
const MAX_TOKENS = 240
const MAX_MAGNITUDE = 1e8
const RELATION = /^(?:[<>≠≮≯≤≥≰≱≪≫≈≉≡≢≃≅∼∝→←↔⇒⇐⇔⟹⟺]|\\(?:lt|gt|n?(?:le|ge)(?:q(?:slant|q)?)?|ll|gg|lesssim|gtrsim|nless|ngtr|ne|neq|not|approx|sim|simeq|equiv|cong|propto|asymp|to|mapsto|gets|leadsto|iff|implies|impliedby|[A-Za-z]*[Aa]rrow))$/
const SPACING = new Set(['\\,', '\\!', '\\;', '\\:', '\\ ', '\\quad', '\\qquad'])
const CLOSE = new Map([['(', ')'], ['[', ']'], ['{', '}'], ['\\lvert', '\\rvert']])
const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)$/
const VARIABLE = /^(?:[A-Za-z]|\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|eta|theta|kappa|lambda|mu|nu|rho|sigma|tau|phi|varphi|psi|omega))$/
const NAMED_FUNCTIONS: Readonly<Record<string, (x: number) => number>> = {
  '\\sin': Math.sin, '\\cos': Math.cos, '\\tan': Math.tan,
  '\\cot': (x) => 1 / Math.tan(x), '\\sec': (x) => 1 / Math.cos(x), '\\csc': (x) => 1 / Math.sin(x),
  '\\arcsin': Math.asin, '\\arccos': Math.acos, '\\arctan': Math.atan,
  '\\ln': Math.log, '\\exp': Math.exp
}
const isFunction = (token: string): boolean => token === '\\log' || Object.hasOwn(NAMED_FUNCTIONS, token)
const isFraction = (token: string): boolean => /^(?:\\frac|\\dfrac|\\tfrac)$/.test(token)
const implicitFactor = (token: string): boolean =>
  VARIABLE.test(token) || token === '\\pi' || token === '\\sqrt' || CLOSE.has(token) || isFraction(token) || isFunction(token)
const bounded = (value: number): number => Math.abs(value) <= MAX_MAGNITUDE ? value : NaN

function equalityParts(latex: string): string[][] | null {
  if (latex.length > MAX_STEP_LENGTH || /&|\\\\|\\begin\b/.test(latex)) return null
  const normalized = latex
    .replace(/\\(?:left|bigl|Bigl|biggl|Biggl)\s*(?:\||\\(?:lvert|vert)\b)/g, '\\lvert ')
    .replace(/\\(?:right|bigr|Bigr|biggr|Biggr)\s*(?:\||\\(?:rvert|vert)\b)/g, '\\rvert ')
    .replace(/\\(?:left|right|big[lr]?|Big[lr]?|bigg[lr]?|Bigg[lr]?)\s*(?=[()[\]])/g, '')
    .replaceAll('−', '-').replaceAll('π', '\\pi ')
  const tokens = normalized.match(/\\[A-Za-z]+|\\[^\r\n]|(?:\d+(?:\.\d+)?|\.\d+)|\S/g) ?? []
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
    else if (token === ')' || token === ']' || token === '}' || token === '\\rvert') {
      if (closes.pop() !== token) return null
    }
    parts.at(-1)!.push(token)
  }
  return closes.length ? null : parts
}

function parseExpression(tokens: readonly string[]): Expression | null {
  if (!tokens.length || /\\[dt]?frac\{d[^{}]*\}\{d[A-Za-z\\]/.test(tokens.join(''))) return null
  const variables = new Set<string>()
  let i = 0
  const peek = (): string => tokens[i] ?? ''
  const take = (token: string): boolean => {
    if (peek() !== token) return false
    i++
    return true
  }
  const expect = (token: string): void => {
    if (!take(token)) throw new Error('未配对的公式分隔符')
  }

  function group(open: string): Evaluate {
    expect(open)
    const inner = sum()
    expect(CLOSE.get(open)!)
    return open === '\\lvert' ? (values, base) => Math.abs(inner(values, base)) : inner
  }

  function scalar(token: string): Evaluate {
    if (NUMBER.test(token)) {
      const value = bounded(Number(token))
      return () => value
    }
    if (token === 'e') return () => Math.E
    if (token === '\\pi') return () => Math.PI
    if (!VARIABLE.test(token)) throw new Error('未识别的公式符号')
    variables.add(token)
    return (values) => values[token]
  }

  function script(): Evaluate {
    if (peek() === '{') return group('{')
    const token = tokens[i++] ?? ''
    if (NUMBER.test(token) && token.length !== 1) throw new Error('多位上下标需要花括号')
    return scalar(token)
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

  function atom(): Evaluate {
    const token = peek()
    if (CLOSE.has(token)) return group(token)
    i++
    if (isFraction(token)) {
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
    const left = atom()
    if (!take('^')) return left
    const right = script()
    return (values, base) => {
      const value = left(values, base)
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
    let left = signed()
    for (;;) {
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
    return i === tokens.length ? { evaluate, variables } : null
  } catch {
    return null
  }
}

function counterexample(left: Expression | null, right: Expression | null): EqualityMismatch | undefined {
  if (!left || !right) return
  const vars = [...(left.variables.size ? left.variables : right.variables)].sort()
  if (left.variables.size && right.variables.size &&
      (vars.length !== right.variables.size || vars.some((v) => !right.variables.has(v)))) return
  let seed = 0x243f6a88
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const ranges = [[0.18, 0.92], [1.12, 2.8], [3.1, 7.6]] as const
  const measurements = (values: Record<string, number>): EqualityMismatch[] => [Math.E, 10].flatMap((base) => {
    const a = left.evaluate(values, base)
    const b = right.evaluate(values, base)
    return Number.isFinite(a) && Number.isFinite(b) ? [{ values, left: a, right: b }] : []
  })
  const equal = (m: EqualityMismatch): boolean => Math.abs(m.left - m.right) <= 1e-8 * Math.max(1, Math.abs(m.left), Math.abs(m.right))
  const sample = (trial: number, signed: boolean) => {
    const [lo, hi] = ranges[trial % ranges.length]
    return Object.fromEntries(vars.map((v) => {
      const magnitude = Math.round((lo + (hi - lo) * random()) * 10_000) / 10_000
      return [v, signed && (trial === 0 || random() < 0.5) ? -magnitude : magnitude]
    }))
  }

  let witness: EqualityMismatch | undefined
  let valid = 0
  for (let trial = 0; trial < (vars.length ? 12 : 1); trial++) {
    const results = measurements(sample(trial, false))
    if (results.some(equal)) return
    // log 的默认底数可能是 e 或 10，两种读法都必须能求值且对不上。
    if (results.length !== 2) continue
    valid++
    witness ??= results[0]
  }
  if (valid < (vars.length ? 4 : 1)) return
  // 负值只用来排除可能是符号条件下成立的等式，例如 x<0 时的 \sqrt{x^2}=-x。
  for (let trial = 0; vars.length && trial < 6; trial++) {
    if (measurements(sample(trial, true)).some(equal)) return
  }
  return witness
}

/** 每步至多返回一组反例，键是原始步骤的零基下标。 */
export function checkDerivation(steps: readonly { latex: string; why?: string }[]): Map<number, EqualityMismatch> {
  const warnings = new Map<number, EqualityMismatch>()
  let tail: Expression | null = null
  for (const [index, step] of steps.entries()) {
    const previous = tail
    tail = null
    try {
      const parts = equalityParts(step.latex)
      if (!parts) continue
      // 只有跨步或有多个等号的行需要中间表达式。首行左侧的名字不作为待验表达式。
      const startsWithEquals = parts.length > 1 && parts[0].length === 0
      const expressions = parts.map(parseExpression)
      tail = expressions.at(-1) ?? null
      // 有时公式省略极限符号或取值条件，只在依据里写明。此时随机点不是同一前提。
      if (step.why && /代入|带入|换元|令|假设|当.+时|极限|趋于|洛必达|等价无穷小|泰勒|麦克劳林|\b(?:substitut\w*|assum\w*|limit)\b/i.test(step.why)) continue
      let mismatch = startsWithEquals ? counterexample(previous, expressions[1]) : undefined
      for (let j = startsWithEquals ? 2 : 1; !mismatch && parts.length > 2 && j < parts.length; j++) {
        if (index === 0 && j === 1 && parts[0].length === 1 && VARIABLE.test(parts[0][0])) continue
        mismatch = counterexample(expressions[j - 1], expressions[j])
      }
      if (mismatch) warnings.set(index, mismatch)
    } catch {
      tail = null
    }
  }
  return warnings
}
