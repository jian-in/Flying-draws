// 逐步验算推导：随机取值代入相邻两步，给不相等的找一组数值反例。
// 误报比漏抓更伤：读不懂、算不准、可能另有前提的步骤一律当成没法验，不猜。
import { differentiate, TooSlow, withBudget } from './numeric.js'
import { rank, reduced, transpose, type Matrix } from './matrix.js'
import { isGrid, lettersIn, mainVariable, nameOf, parseExpression, readLine, sizeOf, valuesOf, wraps, type Expression, type Known, type Line, type Values } from './latexMath.js'

export interface EqualityMismatch {
  values: Record<string, number>
  left: number
  right: number
  /** 矩阵里第一个对不上的元素，[行, 列] 从 1 数 */
  entry?: [row: number, col: number]
  /** 中间有验不了的步骤时，是和更早的哪一步比出来的（零基下标） */
  since?: number
}

// 一次推导最多求这么多次值，多重积分带参数时会很慢；用完了剩下的就不验
const MAX_EVALUATIONS = 3_000_000
const MAX_EVALUATIONS_PER_PAIR = 800_000
/** 中间有验不了的步骤时，往回最多找几步来比 */
const MAX_LOOKBACK = 8
const NEEDED = 4

/**
 * zero：一边是 0、另一边小到分不清是不是误差；rough：数太大，容差里藏得下一个常数。
 * 这两种只在别的取值都没有不等时才算相等。
 */
type Verdict = 'same' | 'different' | 'zero' | 'rough' | 'unsure'
type Comparison = { kind: 'mismatch'; witness: EqualityMismatch } | { kind: 'equal' | 'conditional' | 'unknown' }
const UNKNOWN: Comparison = { kind: 'unknown' }

function judge(a: number, b: number, approximate: boolean, rounding = 0): Verdict {
  // 极限是无穷大：和有限的数肯定不等，都是无穷大时正负号不一定写
  if (Math.abs(a) === Infinity || Math.abs(b) === Infinity) return a === b ? 'same' : Math.abs(a) === Math.abs(b) ? 'unsure' : 'different'
  const gap = Math.abs(a - b)
  const size = Math.max(Math.abs(a), Math.abs(b))
  const tolerance = approximate ? 2e-6 : 1e-8
  if (gap <= tolerance * size) return gap > 0 && tolerance * size > 1e-3 ? 'rough' : 'same'
  if ((a === 0 || b === 0) && gap <= (approximate ? tolerance : 1e-10)) return 'zero'
  return gap <= Math.max(tolerance, rounding * size) ? 'unsure' : 'different'
}

/** 按惯例总是正数的字母：标准差、半径 */
const POSITIVE = /^(?:\\sigma|\\rho|[rR])(?:_|$)/

/** 可复现的随机取值。整数变量从 3 起取，免得 n=1、2 时碰巧相等 */
function sampler(names: readonly string[], integers: ReadonlySet<string>): (trial: number, signed?: boolean) => Record<string, number> {
  let seed = 0x243f6a88
  const random = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000
  }
  const ranges = [[0.18, 0.92], [1.12, 2.8], [3.1, 7.6]] as const
  return (trial, signed = false) => {
    // 级数、反三角函数常常只在 (-1, 1) 里有定义，前面取不够时在这里补
    const [lo, hi] = trial < 12 ? ranges[trial % 3] : [0.1, 0.95]
    return Object.fromEntries(names.map((name) => {
      if (integers.has(name)) return [name, 3 + Math.floor(random() * [4, 6, 8][trial % 3])]
      const magnitude = Math.round((lo + (hi - lo) * random()) * 10_000) / 10_000
      return [name, signed && (trial === 0 || random() < 0.5) && !POSITIVE.test(name) ? -magnitude : magnitude]
    }))
  }
}

/** 式子的值随不随这几个变量变。算不出来就当成会变 */
function depends(e: Expression, names: readonly string[]): boolean {
  if (!names.length) return false
  const sample = sampler([...e.variables], e.integers)
  let steady = 0
  for (let trial = 0; trial < 12 && steady < NEEDED; trial++) {
    const values = sample(trial < 6 ? trial : trial + 6)
    const other = sample(trial < 6 ? trial + 1 : trial + 6)
    const before = valuesOf(e.value, values, Math.E)
    const after = valuesOf(e.value, { ...values, ...Object.fromEntries(names.map((name) => [name, other[name]])) }, Math.E)
    if (![...before, ...after].every(Number.isFinite)) continue
    if (before.some((v, k) => ['different', 'unsure'].includes(judge(v, after[k], e.approximate)))) return true
    steady++
  }
  return steady < NEEDED
}

/** 算不完的当成没法验 */
function attempt(run: () => Comparison): Comparison {
  try {
    return withBudget(MAX_EVALUATIONS_PER_PAIR, run)
  } catch (error) {
    if (error instanceof TooSlow) return UNKNOWN
    throw error
  }
}

const sameValue = (a: Expression, b: Expression): boolean => attempt(() => compare(a, b)).kind === 'equal'
const without = (e: Expression, other: Expression): string[] => [...e.variables].filter((name) => !other.variables.has(name))

/**
 * 含不定积分的式子改成它的导数：原函数只差一个常数，求导以后才能直接比。
 * 不定积分当成独立的数 F，沿 dF = f dx 的方向求导；结果跟 F 有关时会被当成多出来的变量，不验。
 */
function slope(e: Expression, x: string, side: string): Expression {
  const value = e.value
  if (isGrid(value)) return e
  const { antiderivatives } = e
  return {
    ...e,
    value: (values, base) => {
      const start: Record<string, number> = { ...values }
      for (const { name } of antiderivatives) start[name] = values[side + name]
      const rates = antiderivatives.map(({ integrand }) => integrand(start, base))
      return differentiate((t) => {
        const moved = { ...start, [x]: start[x] + t }
        antiderivatives.forEach(({ name }, k) => (moved[name] = start[name] + t * rates[k]))
        return value(moved, base)
      }, 0, 1)
    },
    variables: new Set([...e.variables, ...antiderivatives.map(({ name }) => side + name)]),
    approximate: true,
    antiderivatives: []
  }
}

/**
 * 任意常数 C 可以重新取（e^{x+C} 写成 Ce^x、C/2 还写成 C）。有一边对 C 是一次的，就能解出 C 该取多少，
 * 再换几个点看对不对得上。返回 true 是怎么取都对不上。
 */
function differentFamilies(a: Expression, b: Expression, constants: readonly string[]): boolean {
  const names = [...new Set([...a.variables, ...b.variables])]
  const main = names.filter((name) => !constants.includes(name))
  // 别的字母可能被并进 C 里，只让一个变量变
  const x = ['x', 't', 'y', ...main].find((name) => main.includes(name))
  if (!x || constants.length > 2) return false
  const base = sampler(names, new Set([...a.integers, ...b.integers]))(0)
  const at = (e: Expression, point: number, values: readonly number[]): number =>
    valuesOf(e.value, { ...base, [x]: point, ...Object.fromEntries(constants.map((name, k) => [name, values[k]])) }, Math.E)[0]
  const given = [0.83, 1.71].slice(0, constants.length)
  const points = [0.31, 0.57, 0.83, 1.27, 1.9, 2.6]
  for (const [from, to] of [[a, b], [b, a]]) {
    const rows = points.flatMap((point) => {
      const plain = at(to, point, given.map(() => 0))
      const rates = given.map((_, k) => at(to, point, given.map((_, j) => (j === k ? 1 : 0))) - plain)
      const wanted = at(from, point, given) - plain
      const linear = judge(plain + rates.reduce((sum, rate, k) => sum + rate * given[k], 0), at(to, point, given), true)
      return [...rates, wanted].every(Number.isFinite) && linear !== 'different' ? [{ rates, wanted }] : []
    })
    if (rows.length < constants.length + 3) continue
    const [p, q] = rows
    const det = constants.length === 1 ? p.rates[0] : p.rates[0] * q.rates[1] - p.rates[1] * q.rates[0]
    if (Math.abs(det) < 1e-9) return false
    const solved = constants.length === 1 ? [p.wanted / det] : [(p.wanted * q.rates[1] - p.rates[1] * q.wanted) / det, (p.rates[0] * q.wanted - p.wanted * q.rates[0]) / det]
    return rows.slice(constants.length).filter(({ rates, wanted }) => judge(rates.reduce((sum, rate, k) => sum + rate * solved[k], 0), wanted, true) === 'different').length > 1
  }
  return false
}

/** 随机取值代入两边来比 */
function sample(first: Expression, second: Expression, identical: boolean): Comparison {
  if (sizeOf(first.value) !== sizeOf(second.value)) return UNKNOWN
  let [a, b] = [first, second]
  const primitives = [...a.antiderivatives, ...b.antiderivatives]
  if (primitives.length) {
    const x = primitives[0].variable
    if (primitives.some(({ variable }) => variable !== x) || !a.variables.has(x) || !b.variables.has(x)) return UNKNOWN
    ;[a, b] = [slope(a, x, 'L'), slope(b, x, 'R')]
  }
  // 只有一边才有的变量：式子真的随它变，就多半是代入、定义或方程，不是恒等变形
  if (!(identical && b.variables.size) && (depends(a, without(a, b)) || depends(b, without(b, a)))) return UNKNOWN

  const names = [...new Set([...a.variables, ...b.variables])].sort()
  const integers = new Set([...a.integers, ...b.integers])
  const approximate = a.approximate || b.approximate
  const rounding = a.rounding + b.rounding
  const pick = sampler(names, integers)
  // \log 没写底数时可能是 e 也可能是 10，两种读法都对不上才算不等
  const bases = a.logs || b.logs ? [Math.E, 10] : [Math.E]
  const cols = isGrid(a.value) ? a.value.cols : 1
  let witness: EqualityMismatch | undefined
  let [same, agreeing, weak, different] = [0, 0, 0, 0]
  const run = (trial: number, signed = false): void => {
    const values = pick(trial, signed)
    const verdicts: Verdict[] = []
    let found: EqualityMismatch | undefined
    for (const base of bases) {
      const [left, right] = [valuesOf(a.value, values, base), valuesOf(b.value, values, base)]
      // 带字母时发散只说明取值不在收敛域里，不能拿来比
      if ([...left, ...right].some((v) => Number.isNaN(v) || (names.length && !Number.isFinite(v)))) continue
      const cells = left.map((v, k) => judge(v, right[k], approximate, rounding))
      const off = cells.indexOf('different')
      verdicts.push(off >= 0 ? 'different' : cells.includes('unsure') ? 'unsure' : cells.includes('same') ? 'same' : cells[0])
      if (off >= 0) found ??= { values, left: left[off], right: right[off], ...(left.length > 1 ? { entry: [Math.floor(off / cols) + 1, (off % cols) + 1] as [number, number] } : {}) }
    }
    if (verdicts.includes('same')) {
      // 只含整数变量时，奇偶项常常两边都是 0，不说明别的项也对
      if (!real && valuesOf(a.value, values, Math.E).every((v) => Math.abs(v) < 1e-12)) weak++
      else {
        same++
        if (verdicts.length === bases.length && verdicts.every((v) => v === 'same')) agreeing++
      }
    } else if (verdicts.length === bases.length && verdicts.every((v) => v === 'different')) {
      different++
      witness ??= found
    } else if (verdicts.length === bases.length && !verdicts.includes('different') && !verdicts.includes('unsure')) weak++
  }

  const real = names.some((name) => !integers.has(name))
  const needed = names.length ? NEEDED : 1
  for (let trial = 0; trial < (names.length ? 12 : 1); trial++) run(trial)
  for (let trial = 12; names.length && trial < 24 && same + weak + different < needed; trial++) run(trial)
  // 正负取值下结论不一致时要看题设，不能只凭正数下结论
  for (let trial = 0; real && trial < 6; trial++) run(trial, true)

  if (same && different) {
    // 整数变量取值少，错的式子也会碰巧对上一两次
    if (real || same * 6 > different || !witness) return { kind: 'conditional' }
  } else if (!different) return agreeing + weak >= needed ? { kind: first.abstract || second.abstract ? 'unknown' : 'equal' } : UNKNOWN
  if (different < needed || !witness) return UNKNOWN
  const constants = primitives.length || identical || first.given || second.given ? [] : names.filter((name) => /^C(?:_|$)/.test(name))
  if (constants.length && !differentFamilies(a, b, constants)) return UNKNOWN
  return { kind: 'mismatch', witness }
}

/** 大家默认、常常不写出来的关系：概率里 p+q=1，三角形里 A+B+C=\pi */
const CONVENTIONS: [letters: string[], apply: (values: Values) => Record<string, number>][] = [
  [['p', 'q'], ({ p }) => ({ p: p / 8, q: 1 - p / 8 })],
  [['A', 'B', 'C'], ({ A, B }) => ({ A: A / 6, B: B / 6, C: Math.PI - (A + B) / 6 })]
]
function holdsByConvention(a: Expression, b: Expression): boolean {
  return CONVENTIONS.some(([letters, apply]) => {
    if (!letters.every((name) => a.variables.has(name) || b.variables.has(name))) return false
    const [first, second] = [a, b].map((e): Expression => {
      const { value } = e
      const under = (values: Values): Values => ({ ...values, ...apply(values) })
      const part: Expression['value'] = isGrid(value) ? { ...value, at: (values, base) => value.at(under(values), base) } : (values, base) => value(under(values), base)
      return { ...e, value: part, variables: new Set([...e.variables, ...letters]), abstract: false }
    })
    return sample(first, second, true).kind === 'equal'
  })
}

/** identical：依据已经说明是恒等变形，一边凭空少了字母也算错 */
function compare(a: Expression, b: Expression, identical = false): Comparison {
  const result = sample(a, b, identical)
  return result.kind === 'mismatch' && holdsByConvention(a, b) ? UNKNOWN : result
}

/** 初等变换前后的矩阵：行变换看行最简形，列变换看列最简形，没说清楚是哪种就只看秩 */
function compareTransformed(a: Expression | null, b: Expression | null, operation: Reason['operation']): Comparison {
  if (!a || !b || !isGrid(a.value) || !isGrid(b.value) || sizeOf(a.value) !== sizeOf(b.value)) return UNKNOWN
  const rows = operation === 'rows' || (operation !== 'columns' && (a.value.augmented || b.value.augmented))
  const form = (m: Matrix): Matrix => (rows ? reduced(m) : operation === 'columns' ? reduced(transpose(m)) : [[rank(m)]])
  const canonical = (e: Expression): Expression => {
    const grid = e.value
    if (!isGrid(grid)) return e
    const [height, width] = rows ? [grid.rows, grid.cols] : operation === 'columns' ? [grid.cols, grid.rows] : [1, 1]
    const at = (values: Values, base: number): Matrix => {
      const m = grid.at(values, base)
      return m.flat().every(Number.isFinite) ? form(m) : [[NaN]]
    }
    return { ...e, value: { rows: height, cols: width, at } }
  }
  const { value } = b
  return attempt(() => {
    const result = compare(canonical(a), canonical(b))
    if (result.kind !== 'equal') return result
    // 秩相等只是必要条件；满秩时最简形都是单位矩阵，也看不出对错
    const m = value.at(sampler([...b.variables], b.integers)(0), Math.E)
    return (rows && rank(m) < value.cols) || (operation === 'columns' && rank(m) < value.rows) ? result : UNKNOWN
  })
}

interface Reason {
  /** 提到极限、等价无穷小这些：中间式常常省略极限号，或者只是近似相等 */
  limit: boolean
  /** 去括号、通分、裂项这类依据，说明这一步是恒等变形，没有代入什么 */
  identity: boolean
  operation: 'rows' | 'columns' | ''
  /** 额外的前提牵涉哪些字母，只管得到含这些字母的式子；null 是没写清楚，当成牵涉所有字母 */
  premises: (ReadonlySet<string> | null)[]
}

const LIMIT_WORDS = /极限|趋于|趋近|洛必达|等价(?!变形|转化)|无穷小|泰勒|麦克劳林|\blimit\b|hospital/i
const PREMISE_WORDS = /代入(?!(?:积分)?上下限|端点|公式)|带入|令|设|若|当.+时|题意|已知|条件|约束|(?<!特征)方程|满足|\b(?:substitut\w*|assum\w*|given|let|when|if)\b/i
const IDENTITY_WORDS = /去括号|(?<!泰勒|级数|洛朗|傅里叶)展开(?!式)|合并同类项|通分|约分|因式分解|提(?:取)?公因|配方|裂项|部分分式|恒等|平方差|完全平方|倍角|降幂|诱导公式|和差化积|积化和差/
const INEQUALITY = /[<>≤≥≠]|\\(?:lt|gt|le|ge|leq|geq|leqslant|geqslant|ne|neq|in)(?![A-Za-z])/

function readReason(text: string, latex: string, known: Known): Reason {
  const pieces = text.split('$')
  const math = pieces.filter((_, k) => k % 2 === 1)
  const words = pieces.filter((_, k) => k % 2 === 0).join(' ')
  const premises: Reason['premises'] = []
  // 展开成级数是恒等变形，不是近似
  let limit = LIMIT_WORDS.test(words) && !(/泰勒|麦克劳林/.test(words) && latex.includes('\\sum'))
  for (const piece of math) {
    if (/\\(?:to|rightarrow|sim|approx|lim)(?![A-Za-z])|→|[oO]\(/.test(piece)) limit = true
    else if (INEQUALITY.test(piece)) premises.push(lettersIn(piece))
    else if (piece.includes('=')) {
      // 依据里写的是公式（\sin^2x+\cos^2x=1）就不算前提，写的是 x=2 才算
      const sides = readLine(piece)?.parts.map((part) => parseExpression(part, known)) ?? []
      const identity = sides.length > 1 && sides.every((side, k) => side && (k === 0 || sameValue(sides[k - 1]!, side)))
      if (!identity) premises.push(lettersIn(piece))
    }
  }
  if (!premises.length && PREMISE_WORDS.test(words)) premises.push(null)
  const [rows, columns] = [/行|\brow|\br\s*_?\s*\d/i.test(text), /列|\bcol|\bc\s*_?\s*\d/i.test(text)]
  return { limit, identity: IDENTITY_WORDS.test(words), operation: rows && !columns ? 'rows' : columns && !rows ? 'columns' : '', premises }
}

/** 记下 A=矩阵、f(x)=…、y=…，后面的步骤就能算 |A|、f'(1)、dy/dx。前后两次给的不一样就都不信 */
function define(head: readonly string[], body: Expression | null, known: Known, distrusted: Set<string>): void {
  const target = nameOf(head)
  if (!target) return
  const { name } = target
  if (distrusted.has(name)) return
  const matrix = known.matrices.get(name)
  const old = known.functions.get(name)
  // f(x) 已经给过：f(a)=0 是代入求值，f(x)=0 是求零点，都不是重新定义
  if (old && ((target.parameter && target.parameter !== old.parameter) || (body && !isGrid(body.value) && !body.variables.size))) return
  if (matrix || old) {
    const same = body && sameValue(matrix ?? old!.body, body)
    if (same) return
    distrusted.add(name)
    known.matrices.delete(name)
    known.functions.delete(name)
    return
  }
  if (!body || body.variables.has(name) || body.antiderivatives.length) return
  if (isGrid(body.value)) {
    if (!target.parameter) known.matrices.set(name, body)
    return
  }
  const parameter = target.parameter ?? (body.variables.has('x') ? 'x' : mainVariable(body.variables, body.integers))
  if (parameter && body.variables.has(parameter)) known.functions.set(name, { parameter, body, bare: !target.parameter })
}

export type StepCheck = 'mismatch' | 'verified' | 'conditional' | 'unchecked'
type Step = { latex: string; why?: string }

/** 用等号连着的一串式子 */
interface Chain {
  /** 读不懂的那几段，expression 是 null */
  stations: { expression: Expression | null; step: number }[]
  /** I=… 给这一串起的名字。后面又写到 I 时（循环积分），它不是个独立的变量 */
  name: string
  /** 极限号的哑变量。极限号省略以后，含它的式子只在极限意义下相等 */
  limits: Set<string>
  /** 写到过的字母，包括积分、求和的哑变量 */
  letters: Set<string>
  /** 从一个式子开始，后面还会接着往下算；单独一个方程不算 */
  open: boolean
}

/** 夹在一串等式中间的换元说明（t=\sqrt x、dx=2t\,dt、x=\sin t），不是新的一串 */
function substitutes({ parts, links }: Line, main: Chain): boolean {
  if (parts.length !== 2 || links[0] !== '=' || !main.stations.some(({ expression }) => expression)) return false
  const [left, right] = parts.map((part) => part.join(''))
  if (left === main.name) return false // 同一个 y 又写了一遍，是另起一串
  return /^(?:[tuvws]|d(?:[a-z]|\\[a-z]+))$/.test(left) || /^[tuvws]$/.test(right) || (main.open && /^(?:[a-z]|\\[a-z]+)$/.test(left) && main.letters.has(left))
}

/** 去掉下标的字母 */
const lettersOf = (variables: Iterable<string>): Set<string> => new Set([...variables].map((name) => name.split('_')[0]))
const covers = (letters: ReadonlySet<string>, names: ReadonlySet<string>): boolean => [...names].every((name) => letters.has(name))

/**
 * 逐步验算。mismatches 每步至多一组反例；status 说明每步是验出不等、数值上验过、还是没法验。
 * 键和下标都是原始步骤的零基下标。
 */
export function verifyDerivation(steps: readonly Step[]): { mismatches: Map<number, EqualityMismatch>; status: StepCheck[] } {
  const lines = steps.map((step) => (typeof step?.latex === 'string' ? readLine(step.latex) : null))
  const mismatches = new Map<number, EqualityMismatch>()
  const status: StepCheck[] = steps.map(() => 'unchecked')
  const known: Known = { matrices: new Map(), functions: new Map() }
  const distrusted = new Set<string>()
  const reasons: Reason[] = []
  // 出现过的方程和约束，各自牵涉哪些字母：这些字母以后不再是任意的
  const constraints: ReadonlySet<string>[] = []
  // 写过「S_n=…」这类定义的名字
  const named = new Set<string>()
  const start = (name = ''): Chain => ({ stations: [], name, limits: new Set(), letters: new Set(), open: false })
  let main = start()
  // 换元说明自己的那一串。后面的等号接的是主线，偶尔才接它
  let aside: Chain | null = null
  // 另起一行之前的那一串。下一个等号也可能是接着它算
  let previous: Chain | null = null
  // 上一行是单独一个等式，两边对不上，但它可能是待解的方程
  let doubtful: { index: number; witness: EqualityMismatch; constraints: number } | null = null
  // 上一行用减号打头，分不清是折行还是新的式子：下一个等号对不上时不算错
  let unsure = false

  /** 依据说这一步是去括号、通分这类变形，那么凭空少了字母也是错；少的是有定义的名字就不算 */
  const dropsLetters = (a: Expression, b: Expression): boolean =>
    without(b, a).length === 0 && without(a, b).every((name) => !name.includes('_') && !named.has(name))

  const pair = (chain: Chain, a: Expression, b: Expression, reason: Reason, explained: boolean): Comparison => {
    if ([a, b].some((e) => depends(e, [...chain.limits].filter((name) => e.variables.has(name))))) return UNKNOWN
    if (reason.limit && !a.limits.size && !b.limits.size && [a, b].some((e) => depends(e, [...e.variables]))) return UNKNOWN
    return compare(a, b, explained && reason.identity && dropsLetters(a, b))
  }

  /** 和这一串里最近的、比得了的那一段比。explained：依据说的就是这一步，同一行后面再接的等号不归它管 */
  const settle = (chain: Chain, expression: Expression, index: number, explained: boolean): Comparison => {
    const { stations } = chain
    if (expression.variables.has(chain.name)) return UNKNOWN
    for (let back = stations.length - 1; back >= Math.max(0, stations.length - MAX_LOOKBACK); back--) {
      const { expression: earlier, step } = stations[back]
      if (!earlier) continue
      const direct = back === stations.length - 1
      const result = attempt(() => pair(chain, earlier, expression, reasons[index], explained && direct))
      if (result.kind === 'unknown') continue
      if (result.kind === 'equal') return result
      // 依据里另有前提时，对不上可能只是因为随机取值不满足它。两边都是数就没有这个问题
      const letters = lettersOf([...earlier.variables, ...expression.variables])
      if (letters.size) {
        if (reasons.slice(Math.min(step + 1, index), index + 1).some(({ premises }) => premises.some((names) => !names || covers(letters, names)))) return UNKNOWN
        const general = earlier.claim || expression.claim || (explained && reasons[index].identity)
        if (!general && constraints.some((names) => covers(letters, names))) return UNKNOWN
      }
      if (result.kind !== 'mismatch') return direct ? result : UNKNOWN
      return step < index - 1 ? { kind: 'mismatch', witness: { ...result.witness, since: step } } : result
    }
    return UNKNOWN
  }

  /** 接在等号后面的第一段。中间插过换元说明或者另起过一行时，先弄清它接的是哪一串 */
  const resume = (expression: Expression, index: number): Comparison => {
    const result = settle(main, expression, index, true)
    if (result.kind === 'equal' || (result.kind === 'unknown' && !aside)) return result
    // f'(x)=… 说的就是前一行的 f，不会再接着 f 往下算
    const other = aside ?? (main.stations[0]?.expression?.given ? null : previous)
    if (other && settle(other, expression, index, true).kind === 'equal') {
      main = other
      // 和刚写的对不上、和更早的对得上：接哪一串说不准，不标错也不打勾
      return aside ? { kind: 'equal' } : UNKNOWN
    }
    // 主线是个读不懂的式子，中间插了一行别的计算：这个等号可能是接着主线算
    const awaited = previous?.open && !previous.name && previous.stations.length > 0 && previous.stations.every((station) => !station.expression)
    return unsure || awaited ? UNKNOWN : result
  }

  /** 一个连等式。extra 是同一行里逗号后面的，后面的步骤不接着它算 */
  const statement = (line: Line, index: number, extra = false): Comparison[] => {
    const { parts, links } = line
    const reason = reasons[index]
    const expressions = parts.map((part) => parseExpression(part, known))
    // 写了依据的是完整的一步，没写的才可能是折行
    const joined = extra || steps[index].why ? '' : wraps(lines[index - 1], line)
    const open = extra || steps[index + 1]?.why ? '' : wraps(line, lines[index + 1])
    // 折下来的半截式子不能单独拿来比
    if (joined === 'yes') {
      main.stations.push({ expression: null, step: index })
      if (parts.length === 1) return []
      parts[0] = []
      expressions[0] = null
    }
    const continues = parts.length > 1 && !parts[0].length
    if (links.includes('row') && !expressions.every((e, k) => (k === 0 && continues) || (e && isGrid(e.value)))) {
      if (!extra) main = start()
      return []
    }
    const letters = new Set(parts.flatMap((part) => [...lettersIn(part.join(' '))]))
    const head = continues ? null : nameOf(parts[0])
    let chain = main
    if (!continues) {
      chain = start(parts.length > 1 ? head?.name : '')
      if (extra) reason.premises.push(letters)
      else if (substitutes(line, main)) {
        aside = chain
        reason.premises = [letters]
      } else {
        previous = main
        main = chain
        aside = null
      }
      if (!extra) unsure = joined === 'maybe' && parts.length === 1
    }
    const results: Comparison[] = []
    const equation = !continues && parts.length === 2 && links[0] === '='
    for (const [k, expression] of expressions.entries()) {
      for (const name of expression?.limits ?? []) chain.limits.add(name)
      if (k === 0) {
        if (!continues) chain.stations.push({ expression: open === 'yes' && parts.length === 1 ? null : expression, step: index })
        continue
      }
      let result: Comparison = UNKNOWN
      if (links[k - 1] === 'row') {
        result = compareTransformed(chain.stations.at(-1)?.expression ?? null, expression, reason.operation)
        chain.stations = []
      } else if (expression && continues && k === 1) {
        result = resume(expression, index)
        chain = main
      } else if (expression) result = settle(chain, expression, index, false)
      // 单独一个等式可能是待解的方程；A=…、f(x)=… 是定义。两边都是数、一边是求导这类运算，才断定得了它错
      const [left] = expressions
      const states = left && expression && ((!left.variables.size && !expression.variables.size) || ((left.claim || expression.claim) && !(left.given && expression.given)) || /裂项|部分分式|恒等/.test(steps[index].why ?? ''))
      if (result.kind === 'mismatch' && ((k === parts.length - 1 && open) || (k === 1 && joined === 'maybe'))) result = UNKNOWN
      if (k === 1 && result.kind !== 'equal' && (head || (equation && !states))) {
        if (result.kind === 'mismatch' && !head && !extra) doubtful = { index, witness: result.witness, constraints: constraints.length }
        result = UNKNOWN
      }
      const before = expressions[k - 1]
      const solving = result.kind === 'unknown' && before && expression && Boolean(before.variables.size) !== Boolean(expression.variables.size)
      if ((solving || (equation && result.kind === 'unknown')) && !(head && !expression?.variables.size)) {
        constraints.push(left && expression && equation ? lettersOf([...left.variables, ...expression.variables]) : solving ? lettersOf([...before.variables, ...expression.variables]) : letters)
      }
      if (result.kind === 'mismatch' || result.kind === 'conditional' || (equation && result.kind === 'unknown')) {
        chain.stations = []
        chain.limits = new Set(expression?.limits)
      }
      chain.stations.push({ expression: open && k === parts.length - 1 && result.kind !== 'equal' ? null : expression, step: index })
      // y=(x+1)^2=… 的第一个等号是在定义 y
      if (k === 1 && head && parts.length > 2 && result.kind === 'unknown') continue
      results.push(result)
    }
    for (const name of letters) chain.letters.add(name)
    if (!continues) chain.open = !equation || head !== null || results[0]?.kind === 'equal'
    else {
      aside = previous = null
      unsure = false
    }
    if (head) named.add(head.name)
    if (head && links[0] === '=') define(parts[0], expressions[1], known, distrusted)
    return results
  }

  const check = (step: Step, index: number): Comparison[] => {
    const line = lines[index]
    reasons[index] = readReason(`${step.why ?? ''} ${line?.note ?? ''}`, step.latex, known)
    // 单独一个等式后面又接着「=…」，说明它不是方程，是在往下算：刚才没敢标的错现在可以标了
    if (doubtful && line && line.parts.length > 1 && !line.parts[0].length) {
      mismatches.set(doubtful.index, doubtful.witness)
      status[doubtful.index] = 'mismatch'
      constraints.length = doubtful.constraints
    }
    doubtful = null
    if (!line) {
      main = start()
      aside = previous = null
      return []
    }
    const results = statement(line, index)
    return [...results, ...line.others.flatMap((other) => statement(other, index, true))]
  }

  withBudget(MAX_EVALUATIONS, () => {
    for (const [index, step] of steps.entries()) {
      let results: Comparison[] = []
      try {
        results = check(step, index)
      } catch {
        // 验算只是附带的，出了意外也不能挡住画图
        main = start()
        aside = previous = null
      }
      const mismatch = results.find((r) => r.kind === 'mismatch')
      if (mismatch?.kind === 'mismatch') {
        mismatches.set(index, mismatch.witness)
        status[index] = 'mismatch'
      } else if (results.some((r) => r.kind === 'conditional')) status[index] = 'conditional'
      else if (results.length && results.every((r) => r.kind === 'equal')) status[index] = 'verified'
    }
  })
  return { mismatches, status }
}

/** 每步至多返回一组反例，键是原始步骤的零基下标。 */
export function checkDerivation(steps: readonly Step[]): Map<number, EqualityMismatch> {
  return verifyDerivation(steps).mismatches
}

/** 把单变量的 LaTeX 式子（或 y = …、f(x) = …）编译成函数，给画函数图像用。认不出或含别的变量时返回 null。 */
export function compileFunction(latex: string, variable = 'x'): ((x: number) => number) | null {
  const line = readLine(latex)
  if (!line || line.parts.length > 2 || line.links.includes('row') || line.note) return null
  if (line.parts.length === 2 && !/^(?:[A-Za-z]|[A-Za-z]\([A-Za-z]\))$/.test(line.parts[0].join(''))) return null
  const expression = parseExpression(line.parts.at(-1)!)
  if (!expression || isGrid(expression.value) || expression.antiderivatives.length || [...expression.variables].some((name) => name !== variable)) return null
  const f = expression.value
  return (x) => f({ [variable]: x }, Math.E)
}
