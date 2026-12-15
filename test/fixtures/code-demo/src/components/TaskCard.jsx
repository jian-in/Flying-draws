export default function TaskCard({ task }) {
  return (
    <article className="card">
      <div>
        <h2>{task.title}</h2>
        <p>{task.due}截止</p>
      </div>
      <span className={`tag tag-${task.level}`}>{task.level}</span>
      <button className="done">完成</button>
    </article>
  )
}
