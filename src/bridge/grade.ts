// grade_steps：「批改这几步」的批注。代理只负责把手写认成 LaTeX、给出自己的判断，
// 每一步对不对先拿本地验算比一遍：验出两边不等的一律判错，验过的打「抽样相符」。
// 桥接在发给画布前把它换成一列 add_math 批注。
import { verifyDerivation, type EqualityMismatch, type StepCheck } from './derivationCheck.js'

export const MAX_GRADE_STEPS = 40
export const MAX_GRADE_REASON = 16
export const GRADE_MARK_COLORS = { ok: '#2f9e44', wrong: '#e03131', unclear: '#868e96' } as const

export type GradeVerdict = 'ok' | 'wrong' | 'follows' | 'unclear'
interface GradeStep {
  latex?: unknown
  y?: unknown
  verdict?: unknown
  reason?: unknown
  why?: unknown
}

const VERDICTS = new Set<GradeVerdict>(['ok', 'wrong', 'follows', 'unclear'])
const escapeText = (s: string): string => s.replace(/[\\{}$&#^_%~]/g, (c) => (c === '\\' ? '\\backslash ' : `\\${c}`))
const number = (v: number): string => Number(v.toPrecision(4)).toString()

function witnessText(w: EqualityMismatch): string {
  const at = Object.entries(w.values).map(([k, v]) => `${k}=${number(v)}`).join(', ')
  const where = `${w.since === undefined ? '' : `compared with step ${w.since + 1}, `}${w.entry ? `in matrix entry (${w.entry.join(', ')}) ` : ''}`
  return `${where}${at ? `at ${at} ` : ''}the left side is ${number(w.left)} but the right side is ${number(w.right)}`
}

/** 最终判定：本地验出不等的一律判错；第一处错之后、代理说对的步骤算「承上步」。 */
export function decideGrades(steps: readonly { verdict: GradeVerdict; reason?: string }[], checks: readonly StepCheck[], mismatches?: ReadonlyMap<number, EqualityMismatch>): { verdict: GradeVerdict; reason?: string; verified: boolean; overruled: boolean }[] {
  let lastWrong = -1
  return steps.map((step, k) => {
    const check = checks[k]
    let verdict = step.verdict
    let reason = step.reason
    let overruled = false
    const since = mismatches?.get(k)?.since
    // 和更早的步骤对不上，而中间已经有判错的：错在那里，这一步只是跟着错
    const inherited = since !== undefined && lastWrong > since
    if (check === 'mismatch' && verdict !== 'unclear' && !inherited) {
      if (verdict !== 'wrong') {
        overruled = true
        reason = since === undefined ? '验算：两边不等' : `验算：和第 ${since + 1} 步不等`
      }
      verdict = 'wrong'
    } else if (verdict === 'ok' && lastWrong >= 0) verdict = 'follows'
    if (verdict === 'wrong') lastWrong = k
    return { verdict, reason: verdict === 'wrong' ? reason || '这一步不成立' : undefined, verified: check === 'verified' && verdict === 'ok', overruled }
  })
}

export function gradeMarkLatex(verdict: GradeVerdict, reason: string | undefined, verified: boolean): string {
  if (verdict === 'ok') return verified ? '\\checkmark\\ {\\small\\text{抽样相符}}' : '\\checkmark'
  if (verdict === 'wrong') return `\\times\\ \\text{${escapeText(reason ?? '')}}`
  return verdict === 'follows' ? '\\text{承上步}' : '\\text{? 看不清}'
}

/** 把 grade_steps 换成一列 add_math 批注，并给代理写一段说明。返回 error 时整批都不画。 */
export function expandGrade(op: Record<string, unknown>, index: number): { marks: Record<string, unknown>[]; notes: string } | { error: string } {
  const where = `ops[${index}]`
  const raw = (Array.isArray(op.steps) ? op.steps : []) as GradeStep[]
  if (raw.length === 0 || raw.length > MAX_GRADE_STEPS) return { error: `${where}: grade_steps takes 1 to ${MAX_GRADE_STEPS} steps.` }
  if (typeof op.x !== 'number' || !Number.isFinite(op.x)) return { error: `${where}: grade_steps needs "x", the column for the marks.` }
  const steps: { latex: string; y: number; verdict: GradeVerdict; reason?: string; why?: string }[] = []
  for (const [k, s] of raw.entries()) {
    const latex = typeof s.latex === 'string' ? s.latex.trim() : ''
    const verdict = s.verdict as GradeVerdict
    if (!latex) return { error: `${where}.steps[${k}]: "latex" is empty; write "?" if you cannot read the line.` }
    if (typeof s.y !== 'number' || !Number.isFinite(s.y)) return { error: `${where}.steps[${k}]: needs "y", the top of the line.` }
    if (!VERDICTS.has(verdict)) return { error: `${where}.steps[${k}]: "verdict" must be ok, wrong, follows or unclear.` }
    const reason = typeof s.reason === 'string' ? s.reason.trim() : ''
    if (reason.length > MAX_GRADE_REASON) return { error: `${where}.steps[${k}]: "reason" is longer than ${MAX_GRADE_REASON} characters.` }
    steps.push({ latex, y: s.y, verdict, reason: reason || undefined, why: typeof s.why === 'string' && s.why.trim() ? s.why.trim() : undefined })
  }
  // 看不清的行不参与验算，也不让下一行拿它当上一步
  const { mismatches, status } = verifyDerivation(steps.map((s) => ({ latex: s.verdict === 'unclear' || s.latex === '?' ? '\\text{?}' : s.latex, why: s.why })))
  const decided = decideGrades(steps, status, mismatches)
  const marks = decided.map((d, k) => {
    const mark: Record<string, unknown> = {
      op: 'add_math', grade: true,
      latex: status[k] === 'conditional' && d.verdict === 'ok' ? '\\text{需看取值条件}' : gradeMarkLatex(d.verdict, d.reason, d.verified),
      color: d.verdict === 'ok' ? (status[k] === 'conditional' ? GRADE_MARK_COLORS.unclear : GRADE_MARK_COLORS.ok) : d.verdict === 'wrong' ? GRADE_MARK_COLORS.wrong : GRADE_MARK_COLORS.unclear,
      x: op.x,
      y: steps[k].y
    }
    if (op.frame !== undefined) mark.frame = op.frame
    return mark
  })
  const lines = decided.map((d, k) => {
    const n = k + 1
    const checked = status[k] === 'verified' ? ' (checked numerically)' : ''
    if (status[k] === 'conditional' && d.verdict === 'ok') return `step ${n} depends on the input domain; check the assumptions`
    if (d.overruled) return `step ${n} marked wrong by the numeric check: ${witnessText(mismatches.get(k)!)}. You said it was right — re-read the handwriting; if the transcription "${steps[k].latex}" was wrong, delete this mark and grade again`
    if (d.verdict === 'wrong') return `step ${n} wrong${mismatches.has(k) ? ` (numeric check agrees: ${witnessText(mismatches.get(k)!)})` : ''}`
    if (d.verdict === 'follows' && steps[k].verdict === 'ok') return `step ${n} marked "承上步" because an earlier step is wrong`
    return `step ${n} ${d.verdict}${checked}`
  })
  const first = decided.findIndex((d) => d.verdict === 'wrong')
  const tail = first < 0 ? 'No definite error identified.' : `The first wrong step is step ${first + 1}; write the correct way from there.`
  return { marks, notes: `Graded: ${lines.join('; ')}. ${tail}` }
}
