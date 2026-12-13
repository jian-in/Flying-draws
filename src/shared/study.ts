// 复习用的纯计算：卡片标题里的考点标签、间隔复习排期（FSRS-5 默认参数）、模考报告、自测提示的目标。
import { FRAME_REF_PREFIX } from './canvasPlan.ts'

// —— 考点标签：写在卡片标题里的「#考点」，画布上看得见，改标题就能改 ——

const TOPIC = /(?:^|\s)#([^\s#]{1,20})/g

export function cardTopics(title: string): string[] {
  const out: string[] = []
  for (const m of title.matchAll(TOPIC)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

export function titleWithoutTopics(title: string): string {
  return title.replace(TOPIC, ' ').replace(/\s+/g, ' ').trim()
}

// —— 间隔复习：每张卡片的记录存在卡片的 customData.flyingdraws.review 里，跟着画板走 ——

export type Rating = 1 | 2 | 3 | 4
export const RATINGS: readonly Rating[] = [1, 2, 3, 4]
export const RATING_LABELS: Record<Rating, string> = { 1: '不会', 2: '模糊', 3: '会了', 4: '很熟' }

export interface ReviewState {
  /** 记忆稳定性（天）：回忆概率降到 90% 大约要这么多天 */
  stability: number
  /** 难度 1–10 */
  difficulty: number
  /** 下次复习时间（毫秒时间戳） */
  due: number
  /** 上次复习时间 */
  last: number
  reps: number
  /** 评过「不会」的次数，大于 0 就算错题 */
  lapses: number
  /** 上次的评分 */
  rating: Rating
}

// FSRS-5 默认参数
const W = [0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192, 1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621]
const DECAY = -0.5
const FACTOR = 19 / 81
const DAY = 86_400_000
const MINUTE = 60_000
const MAX_INTERVAL_DAYS = 365

const clampDifficulty = (d: number): number => Math.min(10, Math.max(1, d))
const initialDifficulty = (rating: Rating): number => clampDifficulty(W[4] - Math.exp(W[5] * (rating - 1)) + 1)

/** 过了 elapsedDays 天还记得的概率 */
export function retrievability(elapsedDays: number, stability: number): number {
  return Math.pow(1 + FACTOR * elapsedDays / stability, DECAY)
}

/** 评一次分，算出新的复习记录。「不会」10 分钟后再来，其余按稳定性排到若干天后（目标回忆率 90%）。 */
export function scheduleReview(prev: ReviewState | null, rating: Rating, now: number): ReviewState {
  let stability: number
  let difficulty: number
  if (!prev) {
    stability = W[rating - 1]
    difficulty = initialDifficulty(rating)
  } else {
    const elapsed = Math.max(0, (now - prev.last) / DAY)
    if (elapsed < 1) {
      // 同一天里再评：短期记忆公式
      stability = prev.stability * Math.exp(W[17] * (rating - 3 + W[18]))
    } else {
      const r = retrievability(elapsed, prev.stability)
      stability = rating === 1
        ? Math.min(prev.stability, W[11] * Math.pow(prev.difficulty, -W[12]) * (Math.pow(prev.stability + 1, W[13]) - 1) * Math.exp(W[14] * (1 - r)))
        : prev.stability * (1 + Math.exp(W[8]) * (11 - prev.difficulty) * Math.pow(prev.stability, -W[9]) * (Math.exp(W[10] * (1 - r)) - 1) *
          (rating === 2 ? W[15] : 1) * (rating === 4 ? W[16] : 1))
    }
    const damped = prev.difficulty - W[6] * (rating - 3) * (10 - prev.difficulty) / 9
    difficulty = clampDifficulty(W[7] * initialDifficulty(4) + (1 - W[7]) * damped)
  }
  stability = Math.min(36_500, Math.max(0.1, stability))
  const days = Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.round(stability)))
  return {
    stability,
    difficulty,
    due: rating === 1 ? now + 10 * MINUTE : now + days * DAY,
    last: now,
    reps: (prev?.reps ?? 0) + 1,
    lapses: (prev?.lapses ?? 0) + (rating === 1 ? 1 : 0),
    rating
  }
}

export function readReview(customData: unknown): ReviewState | null {
  const fd = customData && typeof customData === 'object' ? (customData as Record<string, unknown>).flyingdraws : null
  const raw = fd && typeof fd === 'object' ? (fd as Record<string, unknown>).review : null
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const num = (k: string): number | null => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? (r[k] as number) : null)
  const [stability, difficulty, due, last, reps, lapses, rating] = ['stability', 'difficulty', 'due', 'last', 'reps', 'lapses', 'rating'].map(num)
  if (stability === null || difficulty === null || due === null || last === null) return null
  return {
    stability, difficulty, due, last,
    reps: reps ?? 1, lapses: lapses ?? 0,
    rating: rating !== null && RATINGS.includes(rating as Rating) ? (rating as Rating) : 3
  }
}

export function endOfDay(now: number): number {
  const d = new Date(now)
  d.setHours(23, 59, 59, 999)
  return d.getTime()
}

/** 今天之内到期就算该复习 */
export function isDue(review: ReviewState | null, now: number): boolean {
  return Boolean(review && review.due <= endOfDay(now))
}

/** 今日清单可以提前看，自动队列只取已到时的卡片。 */
export function isReadyForReview(review: ReviewState | null, now: number): boolean {
  return Boolean(review && review.due <= now)
}

export function dueLabel(review: ReviewState, now: number): string {
  if (review.due <= now) return '现在'
  if (review.due <= endOfDay(now)) return '今天'
  const days = Math.round((endOfDay(review.due) - endOfDay(now)) / DAY)
  return days === 1 ? '明天' : `${days} 天后`
}

// —— 模考 ——

/** 部分 Fisher–Yates 等概率抽样，再恢复题册的阅读顺序。 */
export function sampleExam<T>(pool: readonly T[], count: number, random = Math.random): T[] {
  const indices = pool.map((_, i) => i)
  const n = Math.min(indices.length, Math.max(0, Math.floor(count)))
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(random() * (indices.length - i))
    ;[indices[i], indices[j]] = [indices[j], indices[i]]
  }
  return indices.slice(0, n).sort((a, b) => a - b).map(i => pool[i])
}

export interface ExamResult {
  frameId: string
  ref: string
  title: string
  topics: string[]
  seconds: number
  rating: Rating | null
}

export interface ExamReport {
  seconds: number
  rated: number
  /** 评「会了」或「很熟」的题数 */
  solid: number
  topics: { topic: string; total: number; solid: number }[]
}

export function examReport(results: readonly ExamResult[]): ExamReport {
  const topics = new Map<string, { topic: string; total: number; solid: number }>()
  for (const r of results) {
    if (r.rating === null) continue
    for (const topic of r.topics.length ? r.topics : ['未标考点']) {
      const t = topics.get(topic) ?? { topic, total: 0, solid: 0 }
      t.total++
      if (r.rating >= 3) t.solid++
      topics.set(topic, t)
    }
  }
  return {
    seconds: results.reduce((s, r) => s + r.seconds, 0),
    rated: results.filter((r) => r.rating !== null).length,
    solid: results.filter((r) => r.rating !== null && r.rating >= 3).length,
    // 掌握得差的考点排前面
    topics: [...topics.values()].sort((a, b) => a.solid / a.total - b.solid / b.total || b.total - a.total)
  }
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`
}

// —— 自测提示：卡住时一级一级给，越来越具体，不揭答案 ——

export const MAX_HINT_LEVEL = 3
const HINT_RULES = [
  '1 级只点方向：这一步该从哪个条件、用什么思路下手，不写公式、不写计算结果。',
  '2 级给出要用的关键公式或定理（写出公式本身），可以说明为什么能用，不代入本题数据、不算出结果。',
  '3 级写出这一步的第一小步（代入或变形后的式子），不写这一步的最终结果，也不写后面的步骤。'
]

export function selfTestHintDisplay(title: string, step: number, level: number): string {
  return `自测提示 ${level}/${MAX_HINT_LEVEL}：「${title}」第 ${step} 步`
}

export function selfTestHintGoal(p: { frameId: string; title: string; step: number; total: number; level: number; stepIds: readonly string[]; at: { x: number; y: number } }): string {
  const key = `${FRAME_REF_PREFIX}${p.frameId}`
  const r = Math.round
  return [
    `用户正在自测题目卡片「${p.title}」（元素 ID ${p.frameId}）：卡片里代理写的 ${p.total} 步讲解对用户是遮住的，用户已经看过前 ${p.step - 1} 步，卡在第 ${p.step} 步（元素 ID：${p.stepIds.join('、')}）。`,
    `请给第 ${p.level} 级提示（共 ${MAX_HINT_LEVEL} 级，一级比一级具体）。${HINT_RULES[Math.min(MAX_HINT_LEVEL, Math.max(1, p.level)) - 1]}`,
    `1. 用 canvas_read（frame 填 "${key}"，image 填 "never"）看清题目和这一步的讲解，取 base_version。`,
    `2. 用 canvas_draw 在卡片右边外面写提示，不带 frame：add_text 放在 (${r(p.at.x)}, ${r(p.at.y)})，开头写「提示 ${p.level}/${MAX_HINT_LEVEL}：」，公式另用 add_math 放在它正下方。`,
    '不要移动、修改或删除卡片里的任何内容，也不要写出第 ' + p.step + ' 步的结果和后面的步骤。回复只说一句「提示已放在卡片右边」，不要在回复里写答案。'
  ].join('\n')
}
