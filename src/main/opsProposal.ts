// 提议转换：把绘图计划中的破坏性修改/删除/移动拦截为待确认标记框与落点预览框。
import type { Bbox } from '../shared/geometry.ts'
import type { DrawPlan, NodeShape, PendingChanges, PlannedMarker, PlannedMoveGhost } from '../shared/canvasPlan.ts'

const SHAPE_WORDS: Record<NodeShape, string> = { rectangle: '矩形', ellipse: '椭圆', diamond: '菱形' }
const MARKER_PAD = 10
const clip = (s: string, max = 30): string => (s.length > max ? `${s.slice(0, max)}…` : s)

// 把一份带改动的计划变成"提议"：新增的照常画在提议层上，改动先不执行，
// 每处改动换成一个标记框（围着目标的虚线框加一句说明），真正的改动放进 pending，等用户接受时再做。
// info.box 给出元素现在的位置，info.name 给出给 agent 看的叫法（如"节点「登录」"）。
export function toProposalPlan(
  plan: DrawPlan,
  info: { box: (ref: string) => Bbox | null; name: (refs: string[]) => string; isFrame?: (ref: string) => boolean },
  newId: () => string
): { plan: DrawPlan; pending: PendingChanges | null } {
  const groups = new Map<string, Set<string>>()
  for (const refs of plan.targetGroups) {
    const key = refs[0]
    if (!key) continue
    const group = groups.get(key) ?? new Set<string>()
    for (const ref of refs) group.add(ref)
    groups.set(key, group)
  }
  const movedByKey = new Map(plan.moves.map((move) => [move.targetKey, move]))
  const markers: PlannedMarker[] = []
  const moveGhosts: PlannedMoveGhost[] = []
  for (const [key, group] of groups) {
    const refs = [...group]
    const move = movedByKey.get(key)
    const boxes = refs.map((ref) => info.box(ref)).filter((b) => b !== null)
    if (!boxes.length && move) boxes.push(move.fromBbox)
    if (!boxes.length) continue
    const x0 = Math.min(...boxes.map((b) => b.x)) - MARKER_PAD
    const y0 = Math.min(...boxes.map((b) => b.y)) - MARKER_PAD
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)) + MARKER_PAD
    const y1 = Math.max(...boxes.map((b) => b.y + b.h)) + MARKER_PAD

    const parts: string[] = []
    const removed = refs.every((ref) => plan.deletes.includes(ref))
    if (removed) {
      parts.push(refs.length > 1 && info.isFrame?.(key) ? `删除卡片及其 ${refs.length - 1} 个子元素` : '删除')
    } else {
      const frameEdit = plan.frameEdits?.find((edit) => edit.elementId === key)
      if (frameEdit) parts.push(`标题改成「${clip(frameEdit.title)}」`)
      const update = plan.updates.find((u) => u.elementId === key && !u.relayout)
      if (update) parts.push(update.label ? `改成「${clip(update.label)}」` : '去掉文字')
      const edit = plan.textEdits.find((t) => t.elementId === key)
      if (edit) parts.push(`改成「${clip(edit.text)}」`)
      const style = plan.styles.find((s) => s.elementId === key)
      if (style) {
        const bits = [
          style.color ? `颜色 ${style.color}` : '',
          style.fill ? `填充 ${style.fill === 'transparent' ? '去掉' : style.fill}` : '',
          style.shape ? `形状 ${SHAPE_WORDS[style.shape]}` : '',
          style.w || style.h ? `大小 ${style.w ?? '不变'}×${style.h ?? '不变'}` : ''
        ].filter(Boolean)
        parts.push(`改样式：${bits.join('、')}`)
      }
    }
    const moveOnly = Boolean(move && !parts.length)
    if (move) parts.push('移走')
    if (!parts.length) continue
    const note = parts.join('，')
    const name = info.name(refs)
    const frameId = newId()
    markers.push({
      frameId,
      noteId: newId(),
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
      tone: removed ? 'delete' : 'change',
      note,
      targets: refs,
      summary: removed ? `删除${name}` : moveOnly ? `移动${name}` : `把${name}${note}`
    })
    if (move) {
      const { targetKey, elementIds, dx, dy, toBbox } = move
      const quotedName = name.match(/「(.+)」/s)?.[1] ?? ''
      const [firstLine, nextLine] = quotedName.split(/\r\n?|\n/, 2)
      const chars = Array.from(firstLine)
      const ellipsis = chars.length > 8 || nextLine !== undefined ? '…' : ''
      const label = chars.length ? `「${chars.slice(0, 8).join('')}${ellipsis}」` : `${move.id} `
      moveGhosts.push({
        ghostId: newId(), frameId, targetKey, elementIds, dx, dy, ...toBbox,
        label: `${label}移到这里`,
        summary: `移动${name}`
      })
    }
  }
  if (!markers.length && !plan.frameLayout) return { plan, pending: null }
  return {
    plan: { ...plan, updates: [], frameEdits: undefined, textEdits: [], styles: [], deletes: [], moves: [], reroutes: undefined, markers, ...(moveGhosts.length ? { moveGhosts } : {}) },
    pending: {
      updates: plan.updates,
      ...(plan.frameEdits?.length ? { frameEdits: plan.frameEdits } : {}),
      ...(plan.frameLayout ? { frameLayout: plan.frameLayout } : {}),
      textEdits: plan.textEdits,
      styles: plan.styles,
      deletes: plan.deletes,
      ...(moveGhosts.length ? {
        moves: plan.moves,
        reroutes: plan.reroutes,
        moveGhosts: moveGhosts.map(({ ghostId, frameId, targetKey, elementIds, x, y, dx, dy, summary }) => (
          { ghostId, frameId, targetKey, elementIds, x, y, dx, dy, summary }
        ))
      } : {}),
      markers: markers.map(({ frameId, targets, summary }) => ({ frameId, targets, summary }))
    }
  }
}
