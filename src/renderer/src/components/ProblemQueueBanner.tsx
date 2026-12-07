// 挂在 AgentPanel 顶部的紧凑一行连讲进度 / 停止说明条。
import type { ProblemQueueSnapshot } from '../problemQueue'
import './ProblemQueueBanner.css'

export function ProblemQueueBanner(props: {
  snapshot: ProblemQueueSnapshot
  onStop(): void
  onDismiss(): void
}) {
  const { snapshot, onStop, onDismiss } = props
  if (snapshot.active && snapshot.progressText) {
    return (
      <div className="fd-agent-queue-bar fd-agent-queue-active" role="status" aria-live="polite">
        <span className="fd-agent-queue-pulse" aria-hidden="true" />
        <span className="fd-agent-queue-text" title={snapshot.progressText}>{snapshot.progressText}</span>
        <button
          type="button"
          className="fd-agent-queue-stop"
          title="停止连讲并中止当前正在讲解的这一题"
          onClick={onStop}
        >
          停止连讲
        </button>
      </div>
    )
  }
  if (!snapshot.notice) return null
  const isDone = snapshot.notice.kind === 'done'
  return (
    <div
      className={`fd-agent-queue-bar ${isDone ? 'fd-agent-queue-done' : 'fd-agent-queue-stopped'}`}
      role={isDone ? 'status' : 'alert'}
    >
      <span className="fd-agent-queue-text">{snapshot.notice.text}</span>
      <button type="button" className="fd-agent-queue-dismiss" aria-label="收起提示" title="收起提示" onClick={onDismiss}>
        ×
      </button>
    </div>
  )
}
