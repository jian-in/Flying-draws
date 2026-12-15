// /draw 和 /propose 的执行管线：版本对照表、画板描述、写入队列、指令落到画布。
import { randomBytes } from 'node:crypto'
import { frameMemberIds, isFrameKind } from '../shared/canvasPlan'
import { bboxOf, buildGraph, type CanvasReadOptions, type SceneElement, type SceneFile } from './semantic'
import { OpsError, createWriteSerializer, describeSceneData, elementFingerprints, planOps, rebaseOps, throwIfAborted, toProposalPlan, unrecordedShortIdConflictMessage, type DrawOp, type DrawPlan, type FingerprintElement, type PendingChanges, type SceneDescribeInput } from './ops'
import { resolveImageOps, type MathRenderRequest, type MathRenderResult } from './imageOps'
import type { DiffElement } from './diff'
import { SEAT_COLORS, nextSeatColor } from './seats'
import { validateBoardId } from './boards'
import type { CanvasReadScope } from '../shared/canvasReadScope'
import { agent, win, currentBoardId, windowReady } from './context'
import type { ScenePack } from '../shared/scenePack'
import { rpc, type Snapshot } from './rpc'
import { HISTORY_LIMIT, seatRegistry, getSession, syncBoardSeats, acceptPack, openBoard, syncFromPage, resolveExistingBoardId, type ScenePayload } from './boardState'
import { bringToFront } from './window'

// ---------- 给 agent 的响应 ----------

export type ImageMode = 'auto' | 'always' | 'never'

// ---------- 每个版本的节点对照表 ----------
// agent 拿到的每一份画板描述，都记下当时"编号 → 元素"的对照和每个元素的指纹。
// agent 之后带着 base_version 来画时，用它把旧编号换算成现在的元素，并判断它要改的东西有没有被别人动过。
// 只放在内存里：应用重启后查不到旧版本，agent 会被要求重新读一次。

export type VersionedElement = FingerprintElement

export function remember(boardId: string, ver: number, elements: readonly VersionedElement[], graph: ReturnType<typeof buildGraph>): void {
  const history = getSession(boardId).history
  history.delete(ver)
  const items = [
    ...graph.nodes.map(({ id, ref, label }) => ({ id, ref, label })),
    ...graph.notes.map(({ id, ref, text }) => ({ id, ref, label: text })),
    ...graph.strokeGroups.filter((g) => g.refs.length > 0).map((g) => ({ id: g.id, ref: g.refs[0], refs: [...g.refs], label: null })),
    ...graph.strokes.map((s) => ({ id: s.id, ref: s.ref, label: null })),
    ...graph.images.map((img) => ({ id: img.id, ref: img.ref, label: null }))
  ]
  history.set(ver, { nodes: items, fingerprints: elementFingerprints(elements) })
  while (history.size > HISTORY_LIMIT) history.delete(history.keys().next().value as number)
}

export type { SceneDescribeInput }

export function describe(
  sceneInput: SceneDescribeInput,
  ver: number,
  opts: { format: string; image: ImageMode } & CanvasReadOptions,
  png: string | null,
  boardId = currentBoardId,
  viewer: string | null = null,
  precomputedGraph?: ReturnType<typeof buildGraph>
) {
  const described = describeSceneData(sceneInput, ver, {
    ...opts, acpPreset: agent.canvasReadPreset(viewer)
  }, png, boardId, viewer, precomputedGraph)
  remember(boardId, ver, described.elements, described.graph)
  return described.result
}

export function imageMode(v: unknown): ImageMode {
  return v === 'always' || v === 'never' ? v : 'auto'
}

// 所有写入排成一队，一次只执行一批，避免两批指令基于同一个旧版本互相覆盖
const writeSerializer = createWriteSerializer()
export function serialized<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return writeSerializer.run(fn, signal)
}

export const newElementId = (): string => `sl_${randomBytes(8).toString('hex')}`

// 请求指定的画板（要求已存在），没指定就是用户眼前那块。只认是哪一块，不切换画面：用户可能正在上面写字
export async function targetBoard(rawBoard: unknown, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  if (typeof rawBoard !== 'string' || !rawBoard.trim()) return currentBoardId
  const parsed = validateBoardId(rawBoard)
  const found = await resolveExistingBoardId(parsed)
  if (!found) throw new Error(`Board "${parsed}" does not exist. Call canvas_open with board "${parsed}" to create it first.`)
  return found
}

/**
 * 一块画板现在的内容。用户眼前那块问页面要（可能还有没落盘的笔迹）；
 * 别的画板切走时已经完整落盘，直接读文件，要截图时让页面在后台画一张。
 * 要在 serialized() 里面调用。
 */
export async function readBoard(
  boardId: string,
  withImage: boolean,
  imageScope?: CanvasReadScope
): Promise<{ version: number; scene: ScenePayload } & Pick<Snapshot, 'pngBase64' | 'view'>> {
  if (boardId === currentBoardId) return syncFromPage(boardId, { image: withImage, imageScope })
  const { json: sceneJson, scene, version } = await openBoard(boardId)
  if (!scene) throw new Error(`Board "${boardId}" has no file on disk.`)
  let pngBase64: string | null = null
  if (withImage) {
    await windowReady
    ;({ pngBase64 } = await rpc<Pick<Snapshot, 'pngBase64'>>('renderScene', { sceneJson, imageScope }, 20_000))
  }
  return { version, scene, pngBase64, view: null }
}

export const viewerOf = (body: Record<string, unknown>): string | null =>
  typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : null

export const actorOf = (body: Record<string, unknown>): string | null =>
  typeof body.as === 'string' && body.as.trim() ? body.as.trim() : viewerOf(body)

export function resolveActor(
  boardId: string,
  body: Record<string, unknown>,
  elements: readonly SceneElement[] = []
): { agent: string | null; seat: boolean; color: string } {
  const session = getSession(boardId)
  syncBoardSeats(boardId, elements)
  const asName = typeof body.as === 'string' && body.as.trim() ? body.as.trim() : null
  const agent = asName || viewerOf(body)
  if (!agent) return { agent: null, seat: false, color: SEAT_COLORS[0] }
  let color = session.seats.get(agent)
  if (!color) {
    color = nextSeatColor(session.seats.values(), session.seats.size)
    session.seats.set(agent, color)
  }
  return { agent, seat: Boolean(asName), color }
}

// /draw 和 /propose 共用：把一批指令画到画布上。proposalId 不为空时画在提议层上。
// 要在 serialized() 里面调用。
export async function drawOps(
  body: Record<string, unknown>,
  proposalId: string | null,
  signal?: AbortSignal
): Promise<{ ok: boolean; result: Record<string, unknown>; elements?: DiffElement[]; pending?: PendingChanges | null; boardId: string }> {
  const boardId = await targetBoard(body.board, signal)
  const onScreen = boardId === currentBoardId
  // 落点要靠页面量文字；窗口最小化时，只有动用户眼前这块才把它叫回来
  if (!win || win.isDestroyed() || (win.isMinimized() && onScreen)) bringToFront()
  await windowReady
  throwIfAborted(signal)
  const session = getSession(boardId)
  // 先拿最新状态，版本号以它为准（用户刚画的几笔可能还没落盘）
  const snap = await readBoard(boardId, false)
  throwIfAborted(signal)
  const { version: ver, scene: parsedSnap } = snap
  const elements = (parsedSnap.elements ?? []) as VersionedElement[]
  const files = (parsedSnap.files ?? null) as Record<string, SceneFile> | null
  const actor = resolveActor(boardId, body, elements)
  const viewer = actor.agent
  const graph = buildGraph(elements, files)
  const current = () => describe({ elements, files }, ver, { format: 'summary', image: 'never' }, null, boardId, viewer, graph)
  const fail = (status: 'invalid' | 'conflict', message: string) => ({ ok: false, boardId, result: { status, error: message, ...current() } })

  let ops = (Array.isArray(body.ops) ? body.ops : []) as DrawOp[]
  const MOVE_ALLOWED_KEYS = new Set(['op', 'id', 'x', 'y', 'dx', 'dy', 'near', 'side', 'gap'])
  for (let i = 0; i < ops.length; i++) {
    const rawOp = ops[i] as unknown as Record<string, unknown> | null
    if (rawOp && typeof rawOp === 'object' && rawOp.op === 'move') {
      const unknown = Object.keys(rawOp).filter((k) => !MOVE_ALLOWED_KEYS.has(k))
      if (unknown.length) return fail('invalid', `ops[${i}]: unknown field(s) on move: ${unknown.join(', ')}`)
    }
  }

  // agent 是基于哪个版本下的指令。和当前版本不一样时，先把指令里的旧编号换算成现在的。
  const rawBase = body.base_version
  if (rawBase !== undefined && rawBase !== null) {
    if (typeof rawBase !== 'number' || !Number.isInteger(rawBase) || rawBase < 0) {
      return fail('invalid', 'base_version must be a non-negative integer')
    }
  }
  const base = typeof rawBase === 'number' ? rawBase : NaN
  const record = Number.isFinite(base) && base !== ver ? session.history.get(base) : undefined
  const nameAt = (id: string) => {
    const trimmed = id.trim()
    const label = record?.nodes.find((n) => n.id === trimmed)?.label
    return label ? `${trimmed} ("${label}")` : trimmed
  }
  if (record) {
    const rebased = rebaseOps(ops, record.nodes, graph)
    if (rebased.gone.length) {
      const verb = rebased.gone.length > 1 ? 'were' : 'was'
      // 手绘组（S1）不一定整组被删：用户删掉其中一笔后，它也不再是读到时的那一组了
      const strokeGroupChanged = rebased.gone.some((id) => /^S\d+$/.test(id.trim()))
      return fail(
        'conflict',
        strokeGroupChanged
          ? `${rebased.gone.map(nameAt).join(', ')} ${verb} deleted or changed after version ${base} (a hand-drawn group may have lost or gained strokes). Read the canvas again and use the new ids.`
          : `${rebased.gone.map(nameAt).join(', ')} ${verb} deleted after version ${base}.`
      )
    }
    ops = rebased.ops
  }

  const conflictBeforePlan = unrecordedShortIdConflictMessage(ops, base, ver, Boolean(record))
  if (conflictBeforePlan) return fail('conflict', conflictBeforePlan)

  // add_image 的数据先解析成带尺寸的图片；add_math 交给页面用 KaTeX 排版成 PNG
  try {
    const resolved = await resolveImageOps(ops, (items: MathRenderRequest[]) => rpc<MathRenderResult[]>('renderMath', { items }, 20_000))
    ops = resolved.map((op, i) => {
      const input = ops[i]
      // 排版按原指令顺序把 add_math 转为图片，此处保留原来的题目卡片落点。
      return op?.op === 'add_image' && input?.op === 'add_math' && input.frame !== undefined ? { ...op, frame: input.frame } : op
    })
  } catch (err) {
    if (err instanceof OpsError) return fail('invalid', err.message)
    throw err
  }
  throwIfAborted(signal)

  let plan: DrawPlan
  try {
    // 没给 direction 时传 undefined：规划器整体仍按 right 排，只是卡片里的节点照旧从上往下堆
    plan = planOps(ops, graph, newElementId, { direction: body.direction === 'down' || body.direction === 'right' ? body.direction : undefined, view: snap.view ?? null, elements })
  } catch (err) {
    if (err instanceof OpsError) return fail('invalid', err.message)
    throw err
  }

  if (proposalId && plan.pageReviews) return fail('invalid', 'review_page only lists opinions for the user to tick, nothing changes until they do. Send it with canvas_draw instead of canvas_propose')

  const refNameEn = (ref: string): string => {
    const node = graph.nodes.find((n) => n.ref === ref)
    if (node) return `${node.id}${node.label ? ` ("${node.label}")` : ''}`
    const edge = graph.edges.find((e) => e.ref === ref)
    if (edge) return `arrow ${edge.from ?? '?'}→${edge.to ?? '?'}${edge.label ? ` ("${edge.label}")` : ''}`
    const note = graph.notes.find((n) => n.ref === ref)
    if (note) return `${note.id} ("${note.text}")`
    const sg = graph.strokeGroups.find((g) => g.refs.includes(ref))
    if (sg) return sg.id
    const st = graph.strokes.find((s) => s.ref === ref)
    if (st) return st.id
    const img = graph.images.find((i) => i.ref === ref)
    if (img) return img.id
    return 'an element'
  }

  // 只新增、或只用稳定 id 做只读 trace_image 的指令在任何版本上都能执行；引用了短编号或改动已有元素时必须过版本与指纹检查：
  if ((plan.existingRefs.length || plan.modifiedRefs.length) && base !== ver) {
    if (!record) {
      // 查不到 agent 读的那个版本，编号与改动基线没法核实
      return fail(
        'conflict',
        Number.isFinite(base)
          ? `The canvas has no record of version ${base} (the app may have restarted, or that read is too old), so node ids like N1 cannot be trusted.`
          : 'These ops refer to or modify elements already on the canvas, so base_version is required.'
      )
    }
    // 引用的节点只要还在就行；但要改动、移动或删除的元素，从那个版本到现在不能被别人动过
    const now = elementFingerprints(elements)
    const touched = plan.modifiedRefs.filter((ref) => record.fingerprints.get(ref) !== now.get(ref))
    if (touched.length) {
      const names = [...new Set(touched.map(refNameEn))]
      return fail('conflict', `${names.join(', ')} ${names.length > 1 ? 'were' : 'was'} changed by someone else after version ${base}.`)
    }
  }

  // 防止同一已有元素同时挂在另一个尚未表态的提议改动列表里（或被直接 draw 绕过待决提议）
  const lockedByPending = new Set<string>()
  for (const p of session.hub.state().pending) {
    const pc = p.pending as PendingChanges | null | undefined
    for (const m of pc?.markers ?? []) for (const t of m.targets) lockedByPending.add(t)
    for (const ref of [...(pc?.frameLayout?.roots ?? []), ...(pc?.frameLayout?.affectedRefs ?? [])]) lockedByPending.add(ref)
  }
  if (lockedByPending.size) {
    const overlapping = [...new Set([...plan.modifiedRefs, ...(plan.frameLayout?.roots ?? [])])].filter((ref) => lockedByPending.has(ref))
    if (overlapping.length) {
      const names = [...new Set(overlapping.map(refNameEn))]
      return fail('conflict', `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} already part of an unanswered proposal on this board.`)
    }
  }
  if (plan.frameLayout && !proposalId) {
    // 用实测宽高扩框时可能多推一张卡片，页面也需要检查这些额外写入的权限与版本。
    const protectedRefs = new Set(lockedByPending)
    if (base !== ver) {
      const now = elementFingerprints(elements)
      for (const [ref, fingerprint] of now) if (record?.fingerprints.get(ref) !== fingerprint) protectedRefs.add(ref)
    }
    plan.frameLayout.protectedRefs = [...protectedRefs]
  }

  const plannedMoves = plan.moves
  const deleted = new Set(plan.deletes)
  const frameChildrenDeleted = new Set(elements.flatMap((el) => (
    !el.isDeleted && isFrameKind(el.type) && deleted.has(el.id) ? frameMemberIds(elements, el.id) : []
  ))).size
  let pending: PendingChanges | null = null
  if (proposalId) {
    const elById = new Map(elements.filter((el) => !el.isDeleted).map((el) => [el.id, el]))
    const box = (ref: string) => {
      const el = elById.get(ref)
      return el ? bboxOf(el) : null
    }
    const name = (refs: string[]) => {
      const first = refs[0]
      const node = graph.nodes.find((n) => n.ref === first)
      if (node) {
        const kind = isFrameKind(node.kind) ? '卡片' : '节点'
        return node.label ? `${kind}「${node.label}」` : `${kind} ${node.id}`
      }
      const edge = graph.edges.find((e) => e.ref === first)
      if (edge) return `连线 ${edge.from ?? '?'}→${edge.to ?? '?'}`
      const note = graph.notes.find((n) => n.ref === first)
      if (note) return `文字「${note.text}」`
      const sg = graph.strokeGroups.find((g) => g.refs.includes(first))
      if (sg) return `手绘 ${sg.id}`
      const st = graph.strokes.find((s) => s.ref === first)
      if (st) return `手绘 ${st.id}`
      const img = graph.images.find((i) => i.ref === first)
      if (img) return `图片 ${img.id}`
      return '元素'
    }
    const converted = toProposalPlan(plan, { box, name, isFrame: (ref) => isFrameKind(elById.get(ref)?.type ?? '') }, newElementId)
    plan = converted.plan
    pending = converted.pending
  }

  throwIfAborted(signal)
  const applied = await rpc<ScenePack>(
    'applyPlan',
    {
      plan, proposalId, agent: actor.agent, seat: actor.seat, color: actor.color,
      // 不在用户眼前的画板：页面在内存里画好交回来，画面不动。落点用不着图片，不带过去
      ...(onScreen ? {} : { background: { board: boardId, title: session.title, sceneJson: JSON.stringify({ ...parsedSnap, files: undefined }) } })
    },
    14_000
  )
  const { version: newVer, scene: parsedAfter } =
    (await acceptPack(onScreen ? applied : { ...applied, complete: true }, boardId)) ?? (await syncFromPage(boardId))
  const afterElements = (parsedAfter.elements ?? []) as VersionedElement[]
  const afterFiles = (parsedAfter.files ?? null) as Record<string, SceneFile> | null
  const after = buildGraph(afterElements as SceneElement[], afterFiles)
  const nodeIds: Record<string, string> = {}
  for (const n of plan.nodes) {
    if (n.traced) continue // 照图还原出来的方框没有 agent 起的名字
    const node = after.nodes.find((x) => x.ref === n.elementId)
    if (node) nodeIds[n.key] = node.id
  }
  const frameIds = Object.fromEntries((plan.frames ?? []).flatMap((frame) => {
    const found = after.nodes.find((node) => node.ref === frame.elementId)
    return frame.key && found ? [[frame.key, found.id]] : []
  }))
  const moved = plan.moves.map((m) => {
    const node = after.nodes.find((x) => x.ref === m.targetKey)
    const note = !node ? after.notes.find((x) => x.ref === m.targetKey) : undefined
    const sg = !node && !note ? after.strokeGroups.find((x) => x.refs.includes(m.targetKey)) : undefined
    const st = !node && !note && !sg ? after.strokes.find((x) => x.ref === m.targetKey) : undefined
    const img = !node && !note && !sg && !st ? after.images.find((x) => x.ref === m.targetKey) : undefined
    const found = node ?? note ?? sg ?? st ?? img
    return {
      id: m.id,
      now_id: found?.id ?? null,
      bbox: found?.bbox ?? m.toBbox,
      ...(m.adjusted ? { adjusted: true } : {}),
      ...(m.overlaps?.length ? { overlaps: m.overlaps } : {})
    }
  })
  const newImages = (plan.images ?? []).map((img) => {
    const found = after.images.find((x) => x.ref === img.elementId)
    return {
      ...(img.key ? { key: img.key } : {}),
      id: found?.id ?? null,
      ref: img.elementId,
      bbox: found?.bbox ?? { x: img.x, y: img.y, w: img.w, h: img.h }
    }
  })
  const proposedMoves = proposalId
    ? plannedMoves.map((m) => ({
        id: m.id,
        bbox: m.toBbox,
        ...(m.adjusted ? { adjusted: true } : {}),
        ...(m.overlaps?.length ? { overlaps: m.overlaps } : {})
      }))
    : []
  return {
    ok: true,
    boardId,
    elements: afterElements as DiffElement[],
    pending,
    result: {
      added: { nodes: plan.nodes.length, edges: plan.edges.length, texts: plan.texts.length, lines: plan.lines?.length ?? 0, images: newImages.length,
        ...(plan.frames?.length ? { frames: plan.frames.length } : {}) },
      changed: {
        updated: plan.updates.filter((u) => !u.relayout).length + plan.textEdits.length,
        ...(plan.frameEdits?.length ? { frames_renamed: plan.frameEdits.length } : {}),
        ...(plan.pageReviews ? { opinions: plan.pageReviews.reduce((sum, review) => sum + review.opinions.length, 0) } : {}),
        styled: plan.styles.length,
        moved: plan.moves.length,
        deleted: plan.deletes.length,
        ...(!proposalId && frameChildrenDeleted ? { frame_children_deleted: frameChildrenDeleted } : {}),
        proposed: plan.markers.length
      },
      node_ids: nodeIds,
      ...(Object.keys(frameIds).length ? { frame_ids: frameIds } : {}),
      ...(newImages.length ? { new_images: newImages } : {}),
      ...(moved.length ? { moved } : {}),
      ...(proposedMoves.length ? { proposed_moves: proposedMoves } : {}),
      ...(onScreen ? {} : { in_background: true }),
      ...describe({ elements: afterElements, files: afterFiles }, newVer, { format: 'summary', image: 'never' }, null, boardId, viewer, after)
    }
  }
}

/** 应用自己排好的内容（项目地图）直接画到眼前这块画板上，不经过指令解析。要在 serialized() 里面调用 */
export async function drawOwnPlan(boardId: string, plan: DrawPlan): Promise<void> {
  await windowReady
  const applied = await rpc<ScenePack>('applyPlan', { plan, proposalId: null, agent: null, seat: false, color: null }, 14_000)
  if (!(await acceptPack(applied, boardId))) await syncFromPage(boardId)
}

export function touchSeat(body: Record<string, unknown>): void {
  seatRegistry.touch({
    bridgeId: typeof body.bridge_id === 'string' ? body.bridge_id : null,
    agent: typeof body.agent === 'string' ? body.agent : null,
    as: typeof body.as === 'string' ? body.as : null
  })
}
