// 不在用户眼前的画板：按文件内容搭一个只在内存里的画布，agent 落点和截图照样走 applyPlan、snapshot，眼前的画面不动。
import { sanitizeScene } from '../../../shared/sanitizeScene'
import { boardBackground } from '../../../shared/paper'
import type { Api, SceneEl } from './types'

type Scene = { elements: SceneEl[]; appState?: Record<string, unknown>; files?: ReturnType<Api['getFiles']>; flyingdraws?: unknown }

/** 只实现 applyPlan 和 snapshot 用到的那几个方法。没有视口，落点时不滚动，也没有「用户正忙」。 */
export function backgroundApi(sceneJson: string): Api {
  const { scene } = sanitizeScene(JSON.parse(sceneJson) as Scene)
  let elements: readonly SceneEl[] = scene.elements
  const files = { ...scene.files }
  const appState = {
    ...scene.appState,
    viewBackgroundColor: boardBackground(scene.appState?.viewBackgroundColor, scene.flyingdraws),
    scrollX: 0, scrollY: 0, width: 0, height: 0, zoom: { value: 1 }, selectedElementIds: {}
  }
  const api = {
    getSceneElementsIncludingDeleted: () => elements,
    getSceneElements: () => elements.filter((el) => !el.isDeleted),
    getAppState: () => appState,
    getFiles: () => files,
    addFiles: (added: Parameters<Api['addFiles']>[0]) => {
      for (const file of added) files[file.id] = file
    },
    updateScene: (next: { elements?: readonly SceneEl[] }) => {
      if (next.elements) elements = next.elements
    },
    scrollToContent: () => undefined
  }
  return api as unknown as Api
}
