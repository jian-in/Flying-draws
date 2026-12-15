// add_plot：用本地求值器精确画函数图像，桥接在发给画布前把它换成一张 SVG 图片（add_image）。
import { compileFunction } from './derivationCheck.js'

export const MAX_PLOT_FUNCTIONS = 4
export const MAX_PLOT_POINTS = 12
const COLORS = ['#1971c2', '#e03131', '#2f9e44', '#f08c00']
const SAMPLES = 800
const MARGIN = { left: 50, right: 20, top: 20, bottom: 34 }
const PLACE_KEYS = ['frame', 'id', 'near', 'side', 'gap', 'x', 'y'] as const
// 中文楷体、数字和字母用衬线体，和画布上代理写的字一致（桥接不能依赖 shared，楷体清单和 src/shared/agentText.ts 各写一份）
const FONT = '&quot;Times New Roman&quot;, &quot;LXGW WenKai&quot;, KaiTi, STKaiti, &quot;Kaiti SC&quot;, BiauKai, serif'
const TICK_SIZE = 14
const LABEL_SIZE = 17
// 标注常压在曲线上，衬一圈白边才看得清
const HALO = 'paint-order="stroke" stroke="#ffffff" stroke-width="4" stroke-linejoin="round"'

interface PlotFunction {
  latex?: unknown
  color?: unknown
  label?: unknown
}
interface PlotPoint {
  x?: unknown
  y?: unknown
  label?: unknown
}

const escapeXml = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
const round = (v: number): string => (Math.round(v * 100) / 100).toString()
const tickLabel = (v: number): string => {
  const text = Number(v.toPrecision(10)).toString()
  return text === '-0' ? '0' : text.replace('-', '−')
}

function niceStep(span: number, count: number): number {
  const raw = span / count
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / magnitude
  return (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * magnitude
}

function ticks(lo: number, hi: number, count: number): number[] {
  const step = niceStep(hi - lo, count)
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v)
  return out
}

function quantile(sorted: readonly number[], q: number): number {
  const at = (sorted.length - 1) * q
  const lo = Math.floor(at)
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (at - lo)
}

/**
 * 把一个 add_plot op 换成 add_image op（SVG）。函数只能含 x；返回 error 时整批都不画。
 * notes 是给代理看的说明（自动取的 y 范围、在哪里断开）。
 */
export function expandPlot(op: Record<string, unknown>, index: number): { image: Record<string, unknown>; notes: string[] } | { error: string } {
  const where = `ops[${index}]`
  const functions = (Array.isArray(op.functions) ? op.functions : []) as PlotFunction[]
  if (functions.length === 0 || functions.length > MAX_PLOT_FUNCTIONS) return { error: `${where}: add_plot takes 1 to ${MAX_PLOT_FUNCTIONS} functions.` }
  const range = Array.isArray(op.x_range) ? (op.x_range as unknown[]).map(Number) : []
  const [a, b] = range
  if (range.length !== 2 || !Number.isFinite(a) || !Number.isFinite(b) || !(a < b)) return { error: `${where}: "x_range" must be [from, to] with from < to.` }
  const compiled: ((x: number) => number)[] = []
  for (const [k, fn] of functions.entries()) {
    const latex = typeof fn.latex === 'string' ? fn.latex.trim() : ''
    const f = latex ? compileFunction(latex, 'x') : null
    if (!f) {
      return {
        error: `${where}.functions[${k}]: cannot plot "${latex}". Write y in terms of x only, e.g. "\\frac{1}{x-1}" or "y=x^2\\ln x"; ` +
          'put * or \\cdot between a letter and "(" (x\\cdot(x+1)), use \\ln or \\lg (\\log is read as ln), no other letters or unknown functions.'
      }
    }
    compiled.push(f)
  }
  const xs = Array.from({ length: SAMPLES + 1 }, (_, k) => a + (b - a) * k / SAMPLES)
  const ys = compiled.map((f) => xs.map((x) => {
    const y = f(x)
    return Number.isFinite(y) ? y : NaN
  }))
  const finite = ys.flat().filter(Number.isFinite).sort((p, q) => p - q)
  if (finite.length < 2) return { error: `${where}: none of the functions has real values on [${a}, ${b}].` }

  let lo: number
  let hi: number
  const given = Array.isArray(op.y_range) ? (op.y_range as unknown[]).map(Number) : null
  if (given) {
    ;[lo, hi] = given
    if (given.length !== 2 || !Number.isFinite(lo) || !Number.isFinite(hi) || !(lo < hi)) return { error: `${where}: "y_range" must be [from, to] with from < to.` }
  } else {
    // 去掉两头的极端值，渐近线附近冲到无穷的部分不撑大坐标
    lo = quantile(finite, 0.03)
    hi = quantile(finite, 0.97)
    if (hi - lo < 1e-9) {
      lo -= 1
      hi += 1
    }
    const pad = (hi - lo) * 0.08
    lo -= pad
    hi += pad
    // 离 0 不远就把 x 轴也框进来
    if (lo > 0 && lo < (hi - lo) * 0.4) lo = -pad
    if (hi < 0 && -hi < (hi - lo) * 0.4) hi = pad
  }

  const width = typeof op.width === 'number' ? op.width : 420
  const height = typeof op.height === 'number' ? op.height : 300
  const innerW = width - MARGIN.left - MARGIN.right
  const innerH = height - MARGIN.top - MARGIN.bottom
  const sx = (x: number): number => MARGIN.left + (x - a) / (b - a) * innerW
  const sy = (y: number): number => MARGIN.top + (hi - y) / (hi - lo) * innerH
  const span = hi - lo
  const clampY = (y: number): number => Math.min(hi + span, Math.max(lo - span, y))

  const parts: string[] = []
  parts.push(`<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="6" fill="#ffffff" stroke="#dee2e6"/>`)
  parts.push(`<clipPath id="plot-area"><rect x="${MARGIN.left}" y="${MARGIN.top}" width="${innerW}" height="${innerH}"/></clipPath>`)
  const xTicks = ticks(a, b, Math.max(3, Math.round(innerW / 70)))
  const yTicks = ticks(lo, hi, Math.max(3, Math.round(innerH / 50)))
  for (const t of xTicks) parts.push(`<line x1="${round(sx(t))}" y1="${MARGIN.top}" x2="${round(sx(t))}" y2="${MARGIN.top + innerH}" stroke="#f1f3f5"/>`)
  for (const t of yTicks) parts.push(`<line x1="${MARGIN.left}" y1="${round(sy(t))}" x2="${MARGIN.left + innerW}" y2="${round(sy(t))}" stroke="#f1f3f5"/>`)

  // 坐标轴：0 在范围里就画在 0 处，否则贴边
  const axisY = lo <= 0 && 0 <= hi ? sy(0) : sy(lo)
  const axisX = a <= 0 && 0 <= b ? sx(0) : sx(a)
  parts.push(`<line x1="${MARGIN.left}" y1="${round(axisY)}" x2="${MARGIN.left + innerW + 8}" y2="${round(axisY)}" stroke="#495057" stroke-width="1.2"/>`)
  parts.push(`<path d="M${round(MARGIN.left + innerW + 8)} ${round(axisY)} l-7 -3.5 v7 z" fill="#495057"/>`)
  parts.push(`<line x1="${round(axisX)}" y1="${MARGIN.top + innerH}" x2="${round(axisX)}" y2="${MARGIN.top - 8}" stroke="#495057" stroke-width="1.2"/>`)
  parts.push(`<path d="M${round(axisX)} ${MARGIN.top - 8} l-3.5 7 h7 z" fill="#495057"/>`)
  parts.push(`<text x="${round(MARGIN.left + innerW + 4)}" y="${round(axisY - 8)}" font-size="${LABEL_SIZE}" font-style="italic" fill="#495057" text-anchor="end">x</text>`)
  parts.push(`<text x="${round(axisX + 7)}" y="${MARGIN.top}" font-size="${LABEL_SIZE}" font-style="italic" fill="#495057">y</text>`)
  for (const t of xTicks) {
    if (Math.abs(sx(t) - axisX) < 1 && axisX !== sx(a)) continue
    parts.push(`<line x1="${round(sx(t))}" y1="${round(axisY - 3)}" x2="${round(sx(t))}" y2="${round(axisY + 3)}" stroke="#495057"/>`)
    parts.push(`<text x="${round(sx(t))}" y="${round(Math.min(axisY + 18, height - 6))}" font-size="${TICK_SIZE}" fill="#495057" text-anchor="middle">${tickLabel(t)}</text>`)
  }
  for (const t of yTicks) {
    if (Math.abs(sy(t) - axisY) < 1) continue
    parts.push(`<line x1="${round(axisX - 3)}" y1="${round(sy(t))}" x2="${round(axisX + 3)}" y2="${round(sy(t))}" stroke="#495057"/>`)
    parts.push(`<text x="${round(Math.max(axisX - 6, 38))}" y="${round(sy(t) + 4.5)}" font-size="${TICK_SIZE}" fill="#495057" text-anchor="end">${tickLabel(t)}</text>`)
  }
  if (a <= 0 && 0 <= b && lo <= 0 && 0 <= hi) parts.push(`<text x="${round(axisX - 5)}" y="${round(axisY + 16)}" font-size="${TICK_SIZE}" fill="#495057" text-anchor="end">O</text>`)

  // 曲线：取不到值或相邻两点跳过大半个画面（渐近线两侧）就断开
  const breaks = new Set<number>()
  const curves: string[] = []
  const labels: string[] = []
  const taken: number[] = []
  for (const [k, series] of ys.entries()) {
    const color = typeof functions[k].color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(functions[k].color as string) ? functions[k].color as string : COLORS[k % COLORS.length]
    let d = ''
    let pen = false
    let last: [number, number] | null = null
    let before = -1
    for (let s = 0; s <= SAMPLES; s++) {
      const y = series[s]
      if (!Number.isFinite(y)) {
        pen = false
        continue
      }
      // 正好采到无定义点（如 x=1 处的 1/(x-1)）：两侧都冲出画面的短缺口也是渐近线
      if (!pen && before >= 0 && s - before <= 3 && Math.abs(y) > span && Math.abs(series[before]) > span) breaks.add((xs[s] + xs[before]) / 2)
      before = s
      const prev = s > 0 ? series[s - 1] : NaN
      // 按截断后的值比：同一侧冲出画面不算断开，从上面跳到下面才算
      if (pen && Math.abs(clampY(y) - clampY(prev)) > 1.5 * span) {
        pen = false
        if (Math.abs(y) > span && Math.abs(prev) > span) breaks.add((xs[s] + xs[s - 1]) / 2)
      }
      d += `${pen ? 'L' : 'M'}${round(sx(xs[s]))} ${round(sy(clampY(y)))}`
      pen = true
      if (y >= lo && y <= hi) last = [xs[s], y]
    }
    // 两侧同号冲向无穷（如 1/x²）不跳变，按 |y| 的尖峰找
    for (let s = 1; s < SAMPLES; s++) {
      const y = Math.abs(series[s])
      if (y > 4 * Math.max(Math.abs(lo), Math.abs(hi)) && y >= Math.abs(series[s - 1]) && y >= Math.abs(series[s + 1])) breaks.add(xs[s])
    }
    curves.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`)
    const label = typeof functions[k].label === 'string' ? functions[k].label.trim() : ''
    if (label && last) {
      const lx = Math.min(sx(last[0]), MARGIN.left + innerW) - 10
      let ly = Math.max(sy(last[1]) - 8, MARGIN.top + 15)
      // 几条曲线从同一处出画面时，标签往下错开一行
      while (taken.some((y) => Math.abs(y - ly) < 20)) ly += 20
      taken.push(ly)
      labels.push(`<text x="${round(lx)}" y="${round(ly)}" font-size="${LABEL_SIZE}" fill="${color}" ${HALO} text-anchor="end">${escapeXml(label)}</text>`)
    }
  }
  // 采样点落不到渐近线正上方：吸附到附近的整数、半整数、π/2 的倍数这类好看的位置
  const spacing = (b - a) / SAMPLES
  const snap = (x: number): number => {
    for (const q of [1, 0.5, Math.PI / 2, Math.PI / 4, 0.25, 0.1]) {
      const nice = Math.round(x / q) * q
      if (Math.abs(nice - x) <= 1.5 * spacing) return Math.abs(nice) < 1e-12 ? 0 : nice
    }
    return x
  }
  const asymptotes = [...breaks].map(snap).sort((p, q) => p - q).filter((x, k, all) => k === 0 || x - all[k - 1] > (b - a) / 50)
  for (const x of asymptotes) {
    parts.push(`<line x1="${round(sx(x))}" y1="${MARGIN.top}" x2="${round(sx(x))}" y2="${MARGIN.top + innerH}" stroke="#adb5bd" stroke-width="1" stroke-dasharray="4 4"/>`)
  }
  parts.push(`<g clip-path="url(#plot-area)">${curves.join('')}</g>`)

  const points = (Array.isArray(op.points) ? op.points : []) as PlotPoint[]
  if (points.length > MAX_PLOT_POINTS) return { error: `${where}: add_plot marks at most ${MAX_PLOT_POINTS} points.` }
  for (const [k, p] of points.entries()) {
    const px = Number(p.x)
    const py = Number(p.y)
    if (!Number.isFinite(px) || !Number.isFinite(py)) return { error: `${where}.points[${k}]: needs numeric x and y.` }
    if (px < a || px > b || py < lo || py > hi) continue
    parts.push(`<circle cx="${round(sx(px))}" cy="${round(sy(py))}" r="3.5" fill="#1e1e1e"/>`)
    const label = typeof p.label === 'string' ? p.label.trim() : ''
    if (label) parts.push(`<text x="${round(sx(px) + 6)}" y="${round(sy(py) - 8)}" font-size="${LABEL_SIZE}" fill="#1e1e1e" ${HALO}>${escapeXml(label)}</text>`)
  }
  parts.push(...labels)

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">${parts.join('')}</svg>`
  const image: Record<string, unknown> = { op: 'add_image', svg, width, plot: true }
  for (const key of PLACE_KEYS) if (op[key] !== undefined) image[key] = op[key]
  const notes = [`y shown from ${tickLabel(Number(lo.toPrecision(4)))} to ${tickLabel(Number(hi.toPrecision(4)))}`]
  if (asymptotes.length) notes.push(`curve breaks near x = ${asymptotes.map((x) => tickLabel(Number(x.toPrecision(4)))).join(', ')} (dashed lines)`)
  return { image, notes }
}
