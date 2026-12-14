// 桥接由 tsc 直编，源码里的 ./xxx.js 导入在测试里解析到对应的 .ts
import { registerHooks } from 'node:module'

const bridge = new URL('../../src/bridge/', import.meta.url).href

export async function fromBridge<T>(load: () => Promise<T>): Promise<T> {
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const local = context.parentURL?.startsWith(bridge) && /^\.\/\w+\.js$/.test(specifier)
      return nextResolve(local ? new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href : specifier, context)
    }
  })
  try {
    return await load()
  } finally {
    hook.deregister()
  }
}
