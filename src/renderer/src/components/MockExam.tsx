// 模考的底部计时栏和交卷后的报告。
import { examReport, formatDuration, RATING_LABELS, RATINGS, type Rating } from '../../../shared/study.ts'
import { useTicker, type MockExamView } from '../useMockExam'
import './SelfTest.css'

export function MockExamBar(props: { view: MockExamView | null; onGoto(index: number): void; onSubmit(): void; onQuit(): void }) {
  const { view, onGoto, onSubmit, onQuit } = props
  const now = useTicker(view?.phase === 'running')
  if (!view || view.phase !== 'running') return null
  const total = view.seconds.reduce((s, v) => s + v, 0) + (now - view.since) / 1000
  const card = view.cards[view.current]
  return (
    <div className="fd-selftest-bar fd-exam-bar" role="status">
      <span className="fd-selftest-label">
        模考 第 {view.current + 1}/{view.cards.length} 题「{card.title}」
        <span className="fd-selftest-progress fd-exam-clock" aria-label="用时">{formatDuration(total)}</span>
      </span>
      <button type="button" disabled={view.current === 0} onClick={() => onGoto(view.current - 1)}>上一题</button>
      <button type="button" disabled={view.current >= view.cards.length - 1} onClick={() => onGoto(view.current + 1)}>下一题</button>
      <button type="button" className="fd-selftest-primary" onClick={onSubmit} title="停止计时，揭开所有讲解，逐题自评">交卷</button>
      <button type="button" onClick={onQuit} title="放弃这次模考，讲解恢复显示">放弃</button>
    </div>
  )
}

export function MockExamReport(props: { view: MockExamView | null; onRate(index: number, rating: Rating): void; onGoto(frameId: string): void; onClose(): void }) {
  const { view, onRate, onGoto, onClose } = props
  if (!view || view.phase !== 'report') return null
  const results = view.cards.map((card, i) => ({ ...card, seconds: view.seconds[i], rating: view.ratings[i] }))
  const report = examReport(results)
  return (
    <aside className="fd-exam-report" aria-label="模考报告">
      <header>
        <h2>模考报告</h2>
        <button type="button" className="fd-exam-close" onClick={onClose} aria-label="关闭报告">×</button>
      </header>
      <p className="fd-exam-summary">
        共 {view.cards.length} 题，用时 {formatDuration(report.seconds)}
        {report.rated ? `，自评会了 ${report.solid}/${report.rated} 题` : ''}
      </p>
      <p className="fd-exam-hint">讲解已经全部揭开。对照着给每道题评一下，评分会记进这道题的复习排期。</p>
      <ol className="fd-exam-list">
        {results.map((r, i) => (
          <li key={r.frameId} data-frame-id={r.frameId}>
            <button type="button" className="fd-exam-card" onClick={() => onGoto(r.frameId)} title="在画布上看这道题">
              <span className="fd-exam-ref">{r.ref}</span>
              <span className="fd-exam-name">{r.title}</span>
              <span className="fd-exam-time">{formatDuration(r.seconds)}</span>
            </button>
            <div className="fd-exam-rate" role="group" aria-label={`${r.ref} 自评`}>
              {RATINGS.map((rating) => (
                <button
                  key={rating}
                  type="button"
                  data-rating={rating}
                  className={r.rating === rating ? 'is-picked' : ''}
                  aria-pressed={r.rating === rating}
                  onClick={() => onRate(i, rating)}
                >
                  {RATING_LABELS[rating]}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ol>
      {report.topics.length ? (
        <section className="fd-exam-topics" aria-label="按考点">
          <h3>按考点</h3>
          {report.topics.map((t) => (
            <div key={t.topic} className="fd-exam-topic">
              <span className="fd-exam-topic-name">{t.topic}</span>
              <span className="fd-exam-topic-track" aria-hidden="true">
                <span style={{ width: `${Math.round((t.solid / t.total) * 100)}%` }} />
              </span>
              <span className="fd-exam-topic-count">{t.solid}/{t.total}</span>
            </div>
          ))}
        </section>
      ) : null}
    </aside>
  )
}
