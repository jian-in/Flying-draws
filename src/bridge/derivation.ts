// 推导链 add_derivation：一步一条公式，后面每一步都要写依据（代入、约分、洛必达……）。
// 桥接在发给画布前把它展开成一串 add_math，画布服务不认识这个 op。
// 每步各是一张公式图，用户可以单独选中某一步追问；以关系符开头的续行（「= …」）
// 前面垫一段和第一步左边等宽的 \phantom，左对齐摆放时等号就落在同一列。
import { checkDerivation, type EqualityMismatch } from './derivationCheck.js'
import { expandPlot } from './plot.js'
import { expandGrade } from './grade.js'

export const MAX_DERIVATION_STEPS = 40
export const MAX_WHY_LENGTH = 60
export const WHY_COLOR = '#868e96'
const DEFAULT_STEP_GAP = 10
// 公式的大小上限与主进程 imageOps 一致，附加标记也必须装得下。
const MAX_MATH_LATEX_LENGTH = 4000
export const DERIVATION_WARNING_SUFFIX = '\\qquad\\textcolor{#e03131}{\\small\\text{（验算存疑）}}'

export interface DerivationStep {
  latex: string
  why?: string
  id?: string
}

// 续行开头的关系符：以这些开头的步骤会和第一步的等号对齐
const LEADING_RELATION =
  /^(?:=|<|>|\\(?:approx|le|leq|leqslant|ge|geq|geqslant|ne|neq|equiv|sim|simeq|cong|propto|Rightarrow|Leftarrow|Leftrightarrow|iff|implies|to)(?![a-zA-Z]))/

/**
 * 第一步里第一个顶层「=」左边的部分：不在花括号里，也不在 \left…\right 里。
 * 有对齐符、换行或环境时不对齐，返回 null。
 */
export function leftOfFirstEquals(latex: string): string | null {
  if (/&|\\\\|\\begin\b/.test(latex)) return null
  let braces = 0
  let delims = 0
  for (let i = 0; i < latex.length; i++) {
    const ch = latex[i]
    if (ch === '\\') {
      const name = /^\\([a-zA-Z]+|.)/.exec(latex.slice(i))?.[1] ?? ''
      if (name === 'left') delims++
      else if (name === 'right') delims--
      i += name.length
      continue
    }
    if (ch === '{') braces++
    else if (ch === '}') braces--
    else if (ch === '=' && braces === 0 && delims === 0) {
      const left = latex.slice(0, i).trim()
      return left ? left : null
    }
    if (braces < 0 || delims < 0) return null
  }
  return null
}

const TEXT_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  '#': '\\#',
  '%': '\\%',
  '&': '\\&',
  _: '\\_',
  '^': '\\textasciicircum{}',
  '~': '\\textasciitilde{}'
}

function escapeText(s: string): string {
  return s.replace(/[\\{}#%&_^~]/g, (c) => TEXT_ESCAPES[c] ?? c)
}

/**
 * 依据文字 → KaTeX 文本。成对的 $…$ 里是公式（如「代入 $x=0$」），原样保留；
 * 其余按纯文字转义。$ 不成对时整句都当纯文字。
 */
export function whyToLatex(why: string): string {
  const parts = why.split('$')
  const body =
    parts.length % 2 === 1
      ? parts.map((p, k) => (k % 2 === 1 ? `$${p}$` : escapeText(p))).join('')
      : escapeText(why).replace(/\$/g, '\\$')
  return `\\qquad\\textcolor{${WHY_COLOR}}{\\small\\text{（${body}）}}`
}

type Op = { op: string } & Record<string, unknown>
type DerivationWarning = EqualityMismatch & { step: number; key: string; chain: readonly string[] }

const PLACE_KEYS = ['near', 'side', 'gap', 'x', 'y'] as const

/**
 * 把 ops 里的 add_derivation 展开成 add_math，add_plot 换成 SVG 图片，grade_steps 验算后换成批注。其余 op 原样保留、顺序不变。
 * 返回 error 时整批都不画。
 */
export function expandDerivations<T extends { op: string }>(ops: readonly T[]): { ops: T[]; warnings: DerivationWarning[]; notes: string[] } | { error: string } {
  const out: T[] = []
  const warnings: DerivationWarning[] = []
  // 给代理看的附加说明（函数图像的范围、批改结果），接在工具返回后面
  const notes: string[] = []
  const usedIds = new Set<string>()
  for (const op of ops) {
    const id = (op as unknown as Op).id
    if (op.op !== 'add_derivation' && typeof id === 'string') usedIds.add(id)
  }
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as unknown as Op
    // add_plot 换成一张 SVG 图片
    if (op.op === 'add_plot') {
      const plot = expandPlot(op, i)
      if ('error' in plot) return plot
      out.push(plot.image as unknown as T)
      notes.push(`Plot ops[${i}]: ${plot.notes.join('; ')}.`)
      continue
    }
    // grade_steps 先本地验算，再换成一列批注
    if (op.op === 'grade_steps') {
      const grade = expandGrade(op, i)
      if ('error' in grade) return grade
      for (const mark of grade.marks) out.push(mark as unknown as T)
      notes.push(grade.notes)
      continue
    }
    if (op.op !== 'add_derivation') {
      out.push(ops[i])
      continue
    }
    const steps = Array.isArray(op.steps) ? (op.steps as DerivationStep[]) : []
    if (steps.length === 0) return { error: `ops[${i}]: add_derivation needs at least one step.` }
    if (steps.length > MAX_DERIVATION_STEPS) {
      return { error: `ops[${i}]: add_derivation takes at most ${MAX_DERIVATION_STEPS} steps; split it into several derivations.` }
    }
    const baseId = typeof op.id === 'string' && op.id.trim() ? op.id.trim() : `d${i + 1}`
    const align = op.align !== false
    const lhs = align ? leftOfFirstEquals(String(steps[0]?.latex ?? '').trim()) : null
    const mismatches = checkDerivation(steps)
    const chain: string[] = []
    let prevId = ''
    for (let k = 0; k < steps.length; k++) {
      const step = steps[k]
      const latex = typeof step?.latex === 'string' ? step.latex.trim() : ''
      if (!latex) return { error: `ops[${i}].steps[${k}]: "latex" is empty.` }
      const why = typeof step.why === 'string' ? step.why.trim() : ''
      if (k > 0 && !why) {
        return {
          error:
            `ops[${i}].steps[${k}]: every step after the first needs "why", a few words on how it follows from the previous line ` +
            '(e.g. "代入 $x=0$", "约分", "洛必达法则"). If one line does several things, split it into several steps.'
        }
      }
      if (why.length > MAX_WHY_LENGTH) {
        return { error: `ops[${i}].steps[${k}]: "why" is longer than ${MAX_WHY_LENGTH} characters; keep it to a few words.` }
      }
      const stepId = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `${baseId}_${k + 1}`
      if (usedIds.has(stepId)) return { error: `ops[${i}].steps[${k}]: id "${stepId}" is already used in this call.` }
      usedIds.add(stepId)
      chain.push(stepId)
      const aligned = k > 0 && lhs && LEADING_RELATION.test(latex) ? `\\phantom{${lhs}}${latex}` : latex
      const formula = `${aligned}${why ? whyToLatex(why) : ''}`
      const mismatch = mismatches.get(k)
      const marked = mismatch && formula.length + DERIVATION_WARNING_SUFFIX.length <= MAX_MATH_LATEX_LENGTH
      if (marked) warnings.push({ ...mismatch, step: k + 1, key: stepId, chain })
      const math: Op = { op: 'add_math', id: stepId, latex: marked ? formula + DERIVATION_WARNING_SUFFIX : formula }
      if (op.font_size !== undefined) math.font_size = op.font_size
      if (op.color !== undefined) math.color = op.color
      // 第一步用调用方给的落点；后面每步贴在上一步正下方，左边对齐
      for (const [key, value] of Object.entries(op)) {
        if (['op', 'id', 'steps', 'align', 'step_gap', 'font_size', 'color', ...PLACE_KEYS].includes(key)) continue
        // 其余字段（例如放进哪张题目卡片的 frame）每一步都带上
        math[key] = value
      }
      if (k === 0) {
        for (const key of PLACE_KEYS) if (op[key] !== undefined) math[key] = op[key]
      } else {
        math.near = prevId
        math.side = 'below'
        math.gap = typeof op.step_gap === 'number' ? op.step_gap : DEFAULT_STEP_GAP
      }
      out.push(math as unknown as T)
      prevId = stepId
    }
  }
  return { ops: out, warnings, notes }
}

export function formatDerivationWarnings(warnings: readonly DerivationWarning[], newImages: unknown, proposed: boolean): string {
  if (!warnings.length) return ''
  const images = new Map<string, { id?: string | null; ref?: string }>()
  if (Array.isArray(newImages)) {
    for (const img of newImages) if (typeof img?.key === 'string') images.set(img.key, img)
  }
  const display = (value: number): string => String(Number(value.toPrecision(7)))
  const rows = warnings.map(({ step, key, values, left, right, entry, since }) => {
    const img = images.get(key)
    const ids = [img?.id, img?.ref ? `element ID ${img.ref}` : ''].filter(Boolean)
    const sample = Object.entries(values).map(([name, value]) => `${name}=${value}`).join(', ')
    return `Step ${step} (${[key, ...ids].join(', ')}): ${sample ? `at ${sample}` : 'for these constants'}${since === undefined ? '' : `, compared with step ${since + 1} (the steps in between could not be checked)`}${entry ? `, matrix entry (${entry.join(', ')})` : ''}, left ≈ ${display(left)}, right ≈ ${display(right)}.`
  })
  const heading = `\nNumerical check flagged possible mismatches. Recheck these steps and their assumptions.\n${rows.join('\n')}`
  if (proposed) return `${heading}\nIf a step is wrong, ask the user to reject this proposal, then propose the corrected derivation with add_derivation.`

  // 每条推导从最早的错步开始重写一次，免得删过以后再用已经换号的 I 编号。
  const firstWarnings = new Map<readonly string[], DerivationWarning>()
  for (const warning of warnings) if (!firstWarnings.has(warning.chain)) firstWarnings.set(warning.chain, warning)
  const repairs = [...firstWarnings.values()].map(({ step: flagged, since, chain }) => {
    // 隔着验不了的步骤比出来的，错可能在中间任何一步
    const step = since === undefined ? flagged : since + 2
    const affected = chain.slice(step - 1).map((key) => images.get(key))
    const ids = affected.map((img) => img?.id ?? img?.ref)
    const previousImage = images.get(chain[step - 2])
    const anchor = previousImage?.ref ?? previousImage?.id
    const targets = ids.every((id) => id !== undefined && id !== null)
      ? ids.join(', ')
      : 'the affected step images after identifying them with canvas_read'
    const placement = step === 1 ? 'at the original position' :
      anchor ? `from the last correct expression with near: ${JSON.stringify(anchor)} and side: "below"` :
        'from the last correct expression, using its image ID as near and side: "below"'
    return `If ${step === flagged ? `step ${step}` : `one of steps ${step} to ${flagged}`} is wrong, use delete_image on ${targets} in one canvas_draw with the current base_version. Then use add_derivation ${placement}. Reuse the original frame if applicable.`
  })
  return `${heading}\n${repairs.join('\n')}`
}
