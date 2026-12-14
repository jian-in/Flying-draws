// 画布外围交互组件：画板命名/删除确认弹窗、提议/请求横幅、右上角「⋯」菜单与保存状态指示。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type SaveStatus =
  | { kind: 'loading' }
  | { kind: 'saving' }
  | { kind: 'idle' }
  | { kind: 'saved'; path: string; version: number; savedAt: string }
  | { kind: 'error'; message: string; label?: string } // label 是给人看的一句话，message 是原始报错

export type MenuItem = {
  label: string
  title?: string
  danger?: boolean
  disabled?: boolean
  sepBefore?: boolean
  onSelect: () => void
}

export function BoardNameModal(props: {
  modeTitle: string
  submitLabel: string
  busyLabel: string
  defaultName: string
  onSubmit: (name: string) => Promise<void>
  onClose: () => void
}) {
  const [name, setName] = useState(props.defaultName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const submit = async () => {
    if (!name.trim()) {
      setError('画板名称不能为空')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await props.onSubmit(name)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="fd-modal-backdrop" onClick={() => !busy && props.onClose()}>
      <div className="fd-modal" role="dialog" aria-label={props.modeTitle} onClick={(e) => e.stopPropagation()}>
        <div className="fd-modal-title">{props.modeTitle}</div>
        <input
          autoFocus
          value={name}
          placeholder="例如：login-flow 或 登录流程"
          onFocus={(e) => e.target.select()}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !busy) void submit()
            if (e.key === 'Escape' && !busy) props.onClose()
          }}
        />
        {error ? <div className="fd-error">{error}</div> : null}
        <div className="fd-modal-actions">
          <button onClick={props.onClose} disabled={busy}>
            取消
          </button>
          <button className="fd-primary" onClick={() => void submit()} disabled={busy}>
            {busy ? props.busyLabel : props.submitLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function ConfirmModal(props: {
  title: string
  message: string
  confirmLabel: string
  busyLabel: string
  onConfirm: () => Promise<void>
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const confirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await props.onConfirm()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="fd-modal-backdrop" onClick={() => !busy && props.onClose()}>
      <div
        className="fd-modal"
        role="dialog"
        aria-label={props.title}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation()
          if (e.key === 'Escape' && !busy) props.onClose()
        }}
      >
        <div className="fd-modal-title">{props.title}</div>
        <div>{props.message}</div>
        {error ? <div className="fd-error">{error}</div> : null}
        <div className="fd-modal-actions">
          <button autoFocus onClick={props.onClose} disabled={busy}>
            取消
          </button>
          <button className="fd-danger" onClick={() => void confirm()} disabled={busy}>
            {busy ? props.busyLabel : props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function Banner(props: {
  title: string
  prompt: string
  queued?: number // 这个请求后面还排着几个
  onSend: (note: string) => Promise<void>
  sendLabel?: string
  onCancel: (note: string) => void | boolean | Promise<void | boolean>
  cancelLabel: string
  children?: ReactNode // 提示语和附言之间的额外内容，比如点选发给哪个席位
  keyboard?: boolean // 用户自己打开的横幅：一出来就把光标放进附言框，Enter 发送、Esc 取消
}) {
  const [note, setNote] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (action: (note: string) => void | boolean | Promise<void | boolean>) => {
    setSending(true)
    setError(null)
    try {
      const result = await action(note)
      if (result === false) setError('操作未生效，请重试')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }
  const send = () => run(props.onSend)
  return (
    <div
      className="fd-banner"
      role="dialog"
      aria-label={props.title}
      onKeyDown={(e) => {
        if (props.keyboard && e.key === 'Escape' && !sending) {
          e.stopPropagation()
          void run(props.onCancel)
        }
      }}
    >
      <div className="fd-banner-title">{props.title}</div>
      <div className="fd-banner-prompt">{props.prompt}</div>
      {props.queued ? <div className="fd-banner-queued">处理完这个，后面还有 {props.queued} 个请求</div> : null}
      {props.children}
      <input
        className="fd-banner-note"
        placeholder={props.keyboard ? '想补充一句话吗？（可不填，Enter 发送，Esc 取消）' : '想补充一句话吗？（可不填）'}
        autoFocus={props.keyboard}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation() // 别让 Excalidraw 把输入当成快捷键
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' && !sending) void send()
          // 上面拦住了冒泡，横幅外层收不到这次按键，Esc 要在这里自己处理
          else if (e.key === 'Escape' && props.keyboard && !sending) void run(props.onCancel)
        }}
      />
      {error ? <div className="fd-error">{error}</div> : null}
      <div className="fd-banner-actions">
        <button onClick={() => void run(props.onCancel)} disabled={sending}>
          {props.cancelLabel}
        </button>
        <button className="fd-primary" onClick={() => void send()} disabled={sending}>
          {sending ? '发送中…' : (props.sendLabel ?? '发送')}
        </button>
      </div>
    </div>
  )
}

// 右上角的「⋯」菜单：不常用的画板操作收在这里，免得和 Excalidraw 的工具栏抢位置
export function MoreMenu({ items }: { items: MenuItem[] }) {
  // 菜单挂到 body 上（不然会被横幅盖住），位置按按钮算：右边对齐，贴在按钮下面
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null)
  const open = pos !== null
  const setOpen = (next: boolean | ((v: boolean) => boolean)) =>
    setPos((prev) => {
      const want = typeof next === 'function' ? next(prev !== null) : next
      const rect = wrap.current?.getBoundingClientRect()
      return want && rect ? { top: rect.bottom + 6, right: window.innerWidth - rect.right } : null
    })
  const wrap = useRef<HTMLDivElement | null>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (!wrap.current?.contains(target) && !menu.current?.contains(target)) setOpen(false)
    }
    const onResize = () => setOpen(false)
    window.addEventListener('resize', onResize)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])
  return (
    <div className="fd-more-wrap" ref={wrap}>
      <button
        className="fd-icon fd-more"
        aria-label="更多画板操作"
        aria-haspopup="menu"
        aria-expanded={open}
        title="更多"
        onClick={() => setOpen((v) => !v)}
      >
        ⋯
      </button>
      {pos
        ? createPortal(
            <div className="fd-menu" role="menu" ref={menu} style={{ top: pos.top, right: pos.right }}>
              {items.flatMap((item) => [
                item.sepBefore ? <div key={`${item.label}-sep`} className="fd-menu-sep" role="separator" /> : null,
                <button
                  key={item.label}
                  role="menuitem"
                  className={item.danger ? 'fd-menu-danger' : undefined}
                  title={item.title}
                  disabled={item.disabled}
                  onClick={() => {
                    setOpen(false)
                    item.onSelect()
                  }}
                >
                  {item.label}
                </button>
              ])}
            </div>,
            document.body
          )
        : null}
    </div>
  )
}

// 保存状态：一个小圆点加两三个字，细节（版本号、时间、路径）放在悬停提示里
export function StatusText({ status }: { status: SaveStatus }) {
  switch (status.kind) {
    case 'loading':
      return <span className="fd-save">载入中…</span>
    case 'idle':
      return <span className="fd-save">未修改</span>
    case 'saving':
      return <span className="fd-save">保存中…</span>
    case 'saved':
      return (
        <span
          className="fd-save fd-save-ok"
          title={`v${status.version} · ${new Date(status.savedAt).toLocaleTimeString()}\n${status.path}`}
        >
          已保存
        </span>
      )
    case 'error':
      return (
        <span className="fd-save fd-save-error" title={status.message}>
          {status.label ?? `出错了：${status.message}`}
        </span>
      )
  }
}
