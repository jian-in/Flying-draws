export default function FilterBar({ value, onChange }) {
  return (
    <nav className="filters">
      {['全部', '高', '中', '低'].map((x) => (
        <button key={x} className={x === value ? 'on' : ''} onClick={() => onChange(x)}>
          {x}
        </button>
      ))}
    </nav>
  )
}
