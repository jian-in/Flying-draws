import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cardTopics, titleWithoutTopics, scheduleReview, readReview, isDue, isReadyForReview, sampleExam, dueLabel, examReport, formatDuration,
  selfTestHintGoal, selfTestHintDisplay, retrievability, type ReviewState
} from '../src/shared/study.ts'

const DAY = 86_400_000

test('模考无放回抽取，按原卡片顺序展示，不改原数组', () => {
  const pool = ['A', 'B', 'C', 'D']
  assert.deepEqual(sampleExam(pool, 2, () => 0.99), ['A', 'D'])
  assert.deepEqual(sampleExam(pool, 9), pool)
  assert.deepEqual(pool, ['A', 'B', 'C', 'D'])
  const pairs = new Map<string, number>()
  for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) {
    const draws = [i / 4, j / 3]
    const pair = sampleExam(pool, 2, () => draws.shift()!).join('')
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
  }
  assert.equal(pairs.size, 6)
  assert.ok([...pairs.values()].every(n => n === 2))
})

test('卡片标题里的 #考点 标签', () => {
  assert.deepEqual(cardTopics('例 12 ✓ #等价无穷小 #洛必达法则 #等价无穷小'), ['等价无穷小', '洛必达法则'])
  assert.deepEqual(cardTopics('C#语言'), [])
  assert.equal(titleWithoutTopics('例 12 ✓ #等价无穷小  #洛必达法则'), '例 12 ✓')
  assert.equal(titleWithoutTopics('例 3'), '例 3')
})

test('间隔复习：第一次评分按 FSRS 初始稳定性排期，「不会」10 分钟后再来', () => {
  const now = Date.UTC(2026, 11, 11, 12)
  const good = scheduleReview(null, 3, now)
  assert.equal(good.due, now + 3 * DAY)
  assert.equal(good.reps, 1)
  assert.equal(good.lapses, 0)
  const easy = scheduleReview(null, 4, now)
  assert.equal(easy.due, now + 16 * DAY)
  const again = scheduleReview(null, 1, now)
  assert.equal(again.due, now + 10 * 60_000)
  assert.equal(again.lapses, 1)
  assert.ok(isDue(again, now))
  assert.ok(!isReadyForReview(again, now + 599_999))
  assert.ok(isReadyForReview(again, now + 600_000))
  assert.ok(!isReadyForReview(null, now))
  assert.ok(!isDue(good, now))
  assert.equal(dueLabel(good, now), '3 天后')
})

test('间隔复习：按时答对稳定性变大、答错变小，难度在 1 到 10 之间', () => {
  const t0 = Date.UTC(2026, 11, 1, 12)
  const first = scheduleReview(null, 3, t0)
  const second = scheduleReview(first, 3, first.due)
  assert.ok(second.stability > first.stability * 2, `${second.stability}`)
  assert.ok(second.due - second.last >= 7 * DAY)
  const lapse = scheduleReview(second, 1, second.due)
  assert.ok(lapse.stability < second.stability)
  assert.ok(lapse.difficulty > second.difficulty)
  assert.equal(lapse.lapses, 1)
  for (const s of [first, second, lapse]) assert.ok(s.difficulty >= 1 && s.difficulty <= 10)
  // 同一天再评一次「会了」：短期公式，稳定性略增
  const sameDay = scheduleReview(first, 3, t0 + 60_000)
  assert.ok(sameDay.stability > first.stability)
  assert.ok(Math.abs(retrievability(first.stability, first.stability) - 0.9) < 1e-9)
})

test('readReview 只认完整的记录', () => {
  const r: ReviewState = scheduleReview(null, 2, 1000)
  assert.deepEqual(readReview({ flyingdraws: { review: r } }), r)
  assert.equal(readReview({ flyingdraws: { review: { stability: 1 } } }), null)
  assert.equal(readReview(null), null)
})

test('模考报告：按考点统计，掌握差的排前面', () => {
  const report = examReport([
    { frameId: 'a', ref: 'F1', title: '例 1', topics: ['极限', '洛必达'], seconds: 300, rating: 3 },
    { frameId: 'b', ref: 'F2', title: '例 2', topics: ['极限'], seconds: 420, rating: 1 },
    { frameId: 'c', ref: 'F3', title: '例 3', topics: [], seconds: 60, rating: null }
  ])
  assert.equal(report.seconds, 780)
  assert.equal(report.rated, 2)
  assert.equal(report.solid, 1)
  assert.deepEqual(report.topics, [{ topic: '极限', total: 2, solid: 1 }, { topic: '洛必达', total: 1, solid: 1 }])
  assert.equal(formatDuration(780), '13:00')
  assert.equal(formatDuration(3725), '1:02:05')
})

test('自测提示的目标：只给当前这一级，写在卡片右边，不改卡片', () => {
  const goal = selfTestHintGoal({ frameId: 'el_F', title: '例 1', step: 3, total: 5, level: 2, stepIds: ['a', 'b'], at: { x: 760.4, y: 150 } })
  assert.match(goal, /卡在第 3 步（元素 ID：a、b）/)
  assert.match(goal, /请给第 2 级提示（共 3 级/)
  assert.match(goal, /关键公式或定理/)
  assert.match(goal, /frame 填 "id:el_F"/)
  assert.match(goal, /放在 \(760, 150\)/)
  assert.match(goal, /不要移动、修改或删除卡片里的任何内容/)
  assert.equal(selfTestHintDisplay('例 1', 3, 2), '自测提示 2/3：「例 1」第 3 步')
})
