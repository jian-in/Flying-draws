// 数值极限、导数、积分和级数。每个都自己估误差，不够准就返回 NaN：宁可不验，也不误报。

export type Fn = (t: number) => number

/** 自估误差超过它，就当成算不出来 */
const ACCURACY = 1e-7
/** 中间结果再大，相减时丢掉的位数就会超过比较用的容差 */
const MAX_MAGNITUDE = 1e8
const MAX_SUM_TERMS = 20_000
const MAX_INTEGRAL_EVALUATIONS = 8_000

let magnitude = MAX_MAGNITUDE
let budget = Infinity

export const bounded = (value: number): number => (Math.abs(value) <= magnitude ? value : NaN)
/** 极限、积分发散得到的无穷大留着：和有限的数比，一定不等 */
export const extended = (value: number): number => (Math.abs(value) === Infinity ? value : bounded(value))
const scaleOf = (value: number): number => Math.max(1, Math.abs(value))

/** 反常积分和级数要在很远的地方取值，期间放宽中间结果的上限 */
function wide(run: () => number): number {
  const before = magnitude
  magnitude = 1e300
  try {
    return run()
  } finally {
    magnitude = before
  }
}

/** 求值次数用完了。多重积分带参数时可能很慢，按次数掐断，同样的输入每次结果都一样 */
export class TooSlow extends Error {}

export function withBudget<T>(evaluations: number, run: () => T): T {
  const before = budget
  budget = Math.min(before, evaluations)
  const start = budget
  try {
    return run()
  } finally {
    budget = before - (start - budget)
  }
}

const counted = (f: Fn): Fn => (t) => {
  if (--budget < 0) throw new TooSlow()
  return f(t)
}

/** 一步步靠近目标的取样。差值反而变大，说明相减时有效位数已经丢光，后面的不要 */
function approach(sample: (level: number) => number, levels: number): number[] {
  const terms: number[] = []
  let step = Infinity
  for (let level = 0; level < levels; level++) {
    const term = sample(level)
    if (!Number.isFinite(term)) {
      if (terms.length) break
      continue // 起步的步子太大，跨出了定义域
    }
    if (terms.length) {
      const move = Math.abs(term - terms.at(-1)!)
      if (move > 2 * step + 1e-13 * scaleOf(term)) break
      step = move
    }
    terms.push(term)
  }
  return terms
}

/** 误差不够小就当算不出来；和 0 的差别还没有误差大，就是 0 */
const settle = (value: number, error: number): number =>
  error > ACCURACY * scaleOf(value) ? NaN : Math.abs(value) <= 10 * error ? 0 : value

/** Richardson 外推：相邻外推值差得最小的那个最准，差值就当成它的误差。 */
function extrapolate(terms: readonly number[], factor: number): number {
  let previous: number[] = []
  let best = NaN
  let error = Infinity
  for (const term of terms) {
    const row = [term]
    for (let j = 1; j <= previous.length; j++) {
      row[j] = row[j - 1] + (row[j - 1] - previous[j - 1]) / (Math.pow(factor, j) - 1)
      const estimate = Math.max(Math.abs(row[j] - row[j - 1]), Math.abs(row[j] - previous[j - 1]))
      if (estimate <= error) {
        error = estimate
        best = row[j]
      }
    }
    previous = row
  }
  return settle(best, error)
}

/** Wynn ε 算法：\sqrt x、x^a 这类极限，上面的多项式外推不灵。数列本身得已经靠近结果，免得给发散的算出个「极限」 */
function wynn(terms: readonly number[]): number {
  if (terms.length < 7) return NaN
  let previous = terms.map(() => 0)
  let current = [...terms]
  let estimate = current.at(-1)!
  let best = NaN
  let error = Infinity
  for (let k = 1; k < terms.length - 1; k++) {
    const next: number[] = []
    for (let i = 0; i + 1 < current.length; i++) {
      const step = current[i + 1] - current[i]
      if (step === 0) return settle(best, error)
      next.push(previous[i + 1] + 1 / step)
    }
    previous = current
    current = next
    if (k % 2) continue
    const value = current.at(-1)!
    const off = Math.max(Math.abs(value - estimate), Math.abs(value - (current.at(-2) ?? Infinity)))
    if (off < error) {
      error = off
      best = value
    }
    estimate = value
  }
  return Math.abs(best - terms.at(-1)!) <= 1e-2 * scaleOf(best) ? settle(best, error) : NaN
}

/** 一路成倍变大就是趋于无穷。只认从头到尾都在涨的：有效位数丢光以后的误差也会成倍变大 */
function blowsUp(sample: (level: number) => number): number {
  let last = NaN
  let rises = 0
  for (let level = 0; level <= 20; level++) {
    const term = sample(level)
    if (Number.isNaN(last)) last = term
    else if (Number.isNaN(term)) break // 超出了取值上限
    else if (term * last <= 0 || Math.abs(term) < 1.3 * Math.abs(last)) return NaN
    else {
      last = term
      rises++
    }
  }
  return rises >= 5 && Math.abs(last) > 1e3 ? Math.sign(last) * Infinity : NaN
}

/** 趋于无穷时返回 ±Infinity，不存在或者算不准时返回 NaN */
export function limitAt(f: Fn, target: number, side: number): number {
  if (Number.isNaN(target)) return NaN
  const at = counted(f)
  const reach = (point: (level: number) => number): number => {
    const sample = (level: number): number => at(point(level))
    const terms = approach(sample, 21)
    const value = extrapolate(terms.slice(0, 16), 2)
    if (!Number.isNaN(value)) return value
    const limit = wynn(terms)
    if (!Number.isNaN(limit)) return limit
    // 有界量乘无穷小（x\sin\frac1x）：忽正忽负，外推不了，但一路越来越贴近 0
    const within = (levels: number[], size: number): boolean => levels.every((level) => Math.abs(sample(level)) <= size)
    return within([7, 8, 9, 10], 2e-2) && within([17, 18, 19, 20], 2e-5) ? 0 : blowsUp(sample)
  }
  if (!Number.isFinite(target)) return reach((level) => Math.sign(target) * 10 * Math.pow(2, level))
  const start = 0.1 * scaleOf(target)
  if (side) return reach((level) => target + (side * start) / Math.pow(2, level))
  const right = reach((level) => target + start / Math.pow(2, level))
  const left = reach((level) => target - start / Math.pow(2, level))
  if (Math.abs(right) === Infinity && Math.abs(left) === Infinity) return right === left ? right : Infinity
  // 左右极限不相等就是极限不存在，不拿来比
  return Math.abs(right - left) <= 10 * ACCURACY * scaleOf(right) ? (right + left) / 2 : NaN
}

export function differentiate(f: Fn, x: number, order: 1 | 2): number {
  if (!Number.isFinite(x)) return NaN
  const at = counted(f)
  const center = order === 2 ? at(x) : 0
  const step = 0.1 * scaleOf(x)
  return extrapolate(approach((level) => {
    const h = step / Math.pow(2, level)
    return order === 1 ? (at(x + h) - at(x - h)) / (2 * h) : (at(x + h) - 2 * center + at(x - h)) / (h * h)
  }, 10), 4)
}

/** 高斯—勒让德的节点和权重，区间 [-1, 1] */
function gaussRule(n: number): [node: number, weight: number][] {
  return Array.from({ length: n }, (_, i) => {
    let x = Math.cos((Math.PI * (i + 0.75)) / (n + 0.5))
    let slope = 1
    for (let pass = 0; pass < 100; pass++) {
      let [p, before] = [1, 0]
      for (let k = 1; k <= n; k++) [p, before] = [((2 * k - 1) * x * p - (k - 1) * before) / k, p]
      slope = (n * (x * p - before)) / (x * x - 1)
      const move = p / slope
      x -= move
      if (Math.abs(move) < 1e-15) break
    }
    return [x, 2 / ((1 - x * x) * slope * slope)]
  })
}
const GAUSS = [gaussRule(14), gaussRule(21)]

/** 光滑的被积函数两种点数算出来一样，直接用；重积分靠它才算得动 */
function gauss(f: Fn, a: number, b: number): number {
  const half = (b - a) / 2
  const [rough, fine] = GAUSS.map((rule) => rule.reduce((sum, [x, w]) => sum + w * f(a + half * (1 + x)), 0) * half)
  return Number.isFinite(fine) && Math.abs(rough - fine) <= 1e-11 * scaleOf(fine) ? fine : NaN
}

/** 自适应 Simpson，能对付绝对值这类折点。区间内取不到有限值、或者冲得很高（多半是瑕点）就返回 NaN。 */
function simpson(f: Fn, a: number, b: number): number {
  let evaluations = 0
  let failed = false
  let ceiling = Infinity
  const at = (t: number): number => {
    evaluations++
    const y = f(t)
    if (!(Math.abs(y) < ceiling)) failed = true
    return y
  }
  const refine = (lo: number, flo: number, hi: number, fhi: number, mid: number, fmid: number, whole: number, tolerance: number, depth: number): number => {
    const left = (lo + mid) / 2
    const right = (mid + hi) / 2
    const fleft = at(left)
    const fright = at(right)
    const first = ((mid - lo) / 6) * (flo + 4 * fleft + fmid)
    const second = ((hi - mid) / 6) * (fmid + 4 * fright + fhi)
    const delta = first + second - whole
    if (failed || evaluations > MAX_INTEGRAL_EVALUATIONS || depth <= 0) {
      failed = true
      return NaN
    }
    if (Math.abs(delta) <= 15 * tolerance) return first + second + delta / 15
    // 折点和跳跃只在一小段里，容差不用跟着一直减半
    const next = Math.max(tolerance / 2, least)
    return refine(lo, flo, mid, fmid, left, fleft, first, next, depth - 1) + refine(mid, fmid, hi, fhi, right, fright, second, next, depth - 1)
  }
  const pieces = 16
  const xs = Array.from({ length: pieces + 1 }, (_, p) => (p === pieces ? b : a + ((b - a) * p) / pieces))
  const mids = xs.slice(1).map((x, p) => (xs[p] + x) / 2)
  const ms = mids.map(at)
  ceiling = 1e3 * Math.max(...ms.map(scaleOf))
  const ys = xs.map(at)
  if (failed) return NaN
  const wholes = ms.map((m, p) => ((xs[p + 1] - xs[p]) / 6) * (ys[p] + 4 * m + ys[p + 1]))
  const tolerance = (1e-9 * scaleOf(wholes.reduce((s, w) => s + w, 0))) / pieces
  const least = tolerance / 10
  let total = 0
  for (let p = 0; p < pieces && !failed; p++) {
    total += refine(xs[p], ys[p], xs[p + 1], ys[p + 1], mids[p], ms[p], wholes[p], tolerance, 40)
  }
  return failed ? NaN : total
}

/**
 * 双指数求积：端点是瑕点、上下限是无穷时用，一侧可以是无穷。换元后两头按双指数衰减，等距取点就很准。
 * 两头的项没有衰减下去（发散、振荡）或加密后不收敛，都返回 NaN。
 */
function doubleExponential(f: Fn, a: number, b: number): number {
  const half = Math.PI / 2
  // t → [取值点, 权重]。有限端点附近用到端点的距离来算，免得相减丢位数
  const place = (t: number): [number, number] => {
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const q = Math.exp(-2 * half * Math.sinh(Math.abs(t)))
      const gap = ((b - a) * q) / (1 + q)
      return [t < 0 ? a + gap : b - gap, ((b - a) * 2 * half * Math.cosh(t) * q) / (1 + q) ** 2]
    }
    const away = Math.exp(half * Math.sinh(t))
    return [Number.isFinite(a) ? a + away : b - away, away * half * Math.cosh(t)]
  }
  const term = (t: number): number => {
    if (Math.abs(t) > 6.7) return NaN
    const [x, w] = place(t)
    if (x === a || x === b || w === 0) return 0 // 已经贴到端点
    return f(x) * w
  }
  let sum = term(0)
  if (!Number.isFinite(sum)) return NaN
  let previous = NaN
  for (let level = 0; level <= 7; level++) {
    const h = Math.pow(2, -level)
    for (const side of [1, -1]) {
      let quiet = 0
      let last = 0
      for (let k = 1; ; k += level ? 2 : 1) {
        const t = side * k * h
        const value = term(t)
        if (!Number.isFinite(value)) {
          // 再远就取不到值了：找到断开的地方，看那里衰减完没有
          let [inside, outside] = [t - side * (level ? 2 : 1) * h, t]
          for (let step = 0; step < 6; step++) {
            const middle = (inside + outside) / 2
            const edge = term(middle)
            if (Number.isFinite(edge)) [inside, last] = [middle, edge]
            else outside = middle
          }
          if (Math.abs(last) > 1e-8 * scaleOf(sum * h)) return NaN
          break
        }
        sum += value
        last = value
        quiet = Math.abs(value) <= 1e-18 * scaleOf(sum) ? quiet + 1 : 0
        if (quiet >= 3) break
      }
    }
    const whole = sum * h
    if (level >= 3 && Math.abs(whole - previous) <= 5e-8 * scaleOf(whole)) return whole
    previous = whole
  }
  return NaN
}

/**
 * |f| 最高的地方。反常积分从这里劈开：窄峰（离 0 很远的正态密度）和区间里的瑕点都落到端点上，
 * 双指数求积在端点附近取点最密，才不会漏掉。到处都是 0（或者太窄没找到）时返回 NaN。
 */
function peak(f: Fn, a: number, b: number): number {
  const height = (x: number): number => (x < a || x > b ? 0 : Math.abs(f(x)) || 0)
  const points: number[] = []
  let gap = (b - a) / 101
  if (Number.isFinite(gap)) for (let k = 0; k < 101; k++) points.push(a + gap * (k + 0.5))
  else {
    const anchor = Number.isFinite(a) ? a : Number.isFinite(b) ? b : 0
    for (let s = 0; s < 1e4; s = s < 15 ? s + 0.25 : s * 1.5) points.push(anchor + s, anchor - s)
  }
  let [best, top] = [points[0], height(points[0])]
  for (const x of points) {
    const y = height(x)
    if (y > top) [best, top] = [x, y]
  }
  if (!Number.isFinite(gap)) gap = Math.max(0.25, Math.abs(best) / 2)
  // 每次缩一半往高处挪：光滑的峰很快就挪不动了，瑕点会一直涨下去
  for (let idle = 0; idle < 6 && gap > 1e-16 * scaleOf(best); gap /= 2) {
    const from = best
    for (const x of [from - gap, from + gap]) {
      const y = height(x)
      if (y > top * 1.001) [best, top, idle] = [x, y, -1]
    }
    idle++
  }
  return top ? best : NaN
}

/** 从 from 往一侧走，|f| 减小得不比 1/距离 快，这一侧的积分就不存在 */
function diverges(f: Fn, from: number, to: number): boolean {
  let last = 0
  for (let k = 5; k <= 18; k++) {
    const h = Math.pow(2, -k)
    const size = Number.isFinite(from) ? Math.abs(f(from + (Number.isFinite(to) ? to - from : Math.sign(to)) * h)) * h : Math.abs(f(Math.sign(from) / h)) / h
    if (!(size > 0 && size >= 0.98 * last)) return false
    last = size
  }
  return true
}

/** 发散时返回 Infinity（不分正负），算不准时返回 NaN */
export function integrate(f: Fn, a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN
  if (a === b) return 0
  if (a > b) return -integrate(f, b, a)
  const at = counted(f)
  if (Number.isFinite(b - a)) {
    const quick = gauss(at, a, b)
    if (!Number.isNaN(quick)) return bounded(quick)
    const careful = simpson(at, a, b)
    if (!Number.isNaN(careful)) return bounded(careful)
  }
  return wide(() => {
    const c = peak(at, a, b)
    const sides = [[a, c], [c, b]].filter(([lo, hi]) => hi > lo)
    if (!sides.length) return NaN
    if (sides.some(([lo, hi]) => diverges(at, lo, hi) || diverges(at, hi, lo))) return Infinity
    const total = sides.reduce((sum, [lo, hi]) => {
      const quick = Number.isFinite(hi - lo) ? gauss(at, lo, hi) : NaN
      return sum + (Number.isNaN(quick) ? doubleExponential(at, lo, hi) : quick)
    }, 0)
    return total
  })
}

/** 从 from 加（乘）到 to，to 可以是正无穷（只限求和）。级数发散时返回 ±Infinity，算不准时返回 NaN。 */
export function accumulate(term: Fn, from: number, to: number, multiply: boolean): number {
  if (!Number.isSafeInteger(from)) return NaN
  if (to === Infinity) return multiply ? NaN : extended(wide(() => infiniteSum(counted(term), from)))
  if (!Number.isSafeInteger(to) || to - from >= MAX_SUM_TERMS) return NaN
  const at = counted(term)
  let total = multiply ? 1 : 0
  for (let k = from; k <= to; k++) total = multiply ? total * at(k) : total + at(k)
  return bounded(total)
}

/** 无穷级数：先看通项像不像收敛的，再用 Levin u 变换加速，几十项就能到 1e-10。 */
function infiniteSum(term: Fn, from: number): number {
  const size = (k: number): number => Math.max(...[0, 1, 2].map((ahead) => Math.abs(term(from + k + ahead))))
  // Raabe 判别：通项像 1/n^p 时趋于 p，p 不大于 1 就发散
  const raabe = (k: number): number => (from + k) * (term(from + k) / term(from + k + 1) - 1)
  for (const far of [60, 30]) {
    const [now, next] = [term(from + far), term(from + far + 1)]
    if (!Number.isFinite(now) || !Number.isFinite(next)) continue
    if (now * next > 0) {
      const p = 2 * raabe(far) - raabe(far / 2)
      if (p < 1.02) return Math.sign(now) * Infinity
      if (p < 1.3) return NaN // 收敛得太慢，分不清
    } else if (size(far) > 0.95 * size(far / 2)) return NaN // 通项不趋于零，忽正忽负
    break
  }
  const numerators: number[] = []
  const denominators: number[] = []
  let sum = 0
  let value = NaN
  let change = Infinity
  let best = NaN
  let error = Infinity
  let quiet = 0
  for (let k = from, n = 0; k < from + 100; k++) {
    const a = term(k)
    if (!Number.isFinite(a)) return NaN
    sum += a
    quiet = Math.abs(a) <= 1e-17 * Math.abs(sum) ? quiet + 1 : 0
    if (quiet >= 4) return sum
    if (a === 0) continue // k=0 那项常常是零，变换里不能拿它当分母
    let part = 1 / (1 + n)
    denominators[n] = part / ((1 + n) * a)
    numerators[n] = sum * denominators[n]
    const ratio = n * part
    for (let j = 1; j <= n; j++) {
      const factor = (n - j + 1) * part
      numerators[n - j] = numerators[n - j + 1] - factor * numerators[n - j]
      denominators[n - j] = denominators[n - j + 1] - factor * denominators[n - j]
      part *= ratio
    }
    n++
    const next = numerators[0] / denominators[0]
    // 连着两次都没怎么动才算稳；再往后会被舍入误差带偏，留着最稳的那个
    const moved = Math.abs(next - value)
    if (n > 6 && Math.max(moved, change) < error) [best, error] = [next, Math.max(moved, change)]
    ;[value, change] = [next, moved]
    if (error <= 1e-15 * scaleOf(best)) break
  }
  return error <= 1e-9 * scaleOf(best) ? best : NaN
}

export function factorial(n: number, step: 1 | 2 = 1): number {
  if (!Number.isSafeInteger(n) || n < 0 || n > 170) return NaN
  let total = 1
  for (let k = n; k > 1; k -= step) total *= k
  return bounded(total)
}

export function binomial(n: number, k: number): number {
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(k) || n < 0 || n > 1000) return NaN
  if (k < 0 || k > n) return 0
  let total = 1
  for (let i = 1; i <= Math.min(k, n - k); i++) total = (total * (n - i + 1)) / i
  return bounded(Math.round(total))
}
