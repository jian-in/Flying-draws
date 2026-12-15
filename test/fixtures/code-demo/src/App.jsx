import { useState } from 'react'
import TaskCard from './components/TaskCard.jsx'
import FilterBar from './components/FilterBar.jsx'
import './app.css'

const TASKS = [
  { id: 1, title: '整理错题本', due: '今天', level: '高' },
  { id: 2, title: '写周报', due: '明天', level: '中' },
  { id: 3, title: '给盆栽换土', due: '周六', level: '低' }
]

export default function App() {
  const [filter, setFilter] = useState('全部')
  return (
    <main>
      <header>
        <h1>我的任务</h1>
        <button className="add">新建任务</button>
      </header>
      <FilterBar value={filter} onChange={setFilter} />
      <section className="list">
        {TASKS.filter((t) => filter === '全部' || t.level === filter).map((t) => (
          <TaskCard key={t.id} task={t} />
        ))}
      </section>
    </main>
  )
}
