import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'src')

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function layerOf(absPath: string): 'main' | 'renderer' | 'preload' | 'bridge' | 'shared' | null {
  const rel = relative(SRC, absPath).replace(/\\/g, '/')
  if (rel.startsWith('..')) return null
  const head = rel.split('/')[0]
  if (head === 'main' || head === 'renderer' || head === 'preload' || head === 'bridge' || head === 'shared') return head
  return null
}

function collectLayerViolations(
  fromLayer: 'main' | 'renderer' | 'preload' | 'bridge' | 'shared',
  forbiddenTargets: ReadonlySet<'main' | 'renderer' | 'preload' | 'bridge' | 'shared'>
): string[] {
  const violations: string[] = []
  for (const file of listSourceFiles(join(SRC, fromLayer))) {
    const text = readFileSync(file, 'utf8')
    IMPORT_RE.lastIndex = 0
    for (const match of text.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2]
      if (!specifier || !specifier.startsWith('.')) continue
      const resolved = resolve(dirname(file), specifier)
      const targetLayer = layerOf(resolved)
      if (targetLayer && forbiddenTargets.has(targetLayer)) {
        violations.push(`${relative(ROOT, file).replace(/\\/g, '/')} -> ${specifier} (${fromLayer} -> ${targetLayer})`)
      }
    }
  }
  return violations
}

test('架构边界：renderer 只能依赖自身与 shared，不得直接导入 main / bridge / preload', () => {
  assert.deepEqual(collectLayerViolations('renderer', new Set(['main', 'bridge', 'preload'])), [])
})

test('架构边界：shared 必须保持纯共享层，不得反向依赖 main / renderer / bridge / preload', () => {
  assert.deepEqual(collectLayerViolations('shared', new Set(['main', 'renderer', 'bridge', 'preload'])), [])
})

test('架构边界：bridge 必须独立编译打包，不得依赖 main / renderer / preload / shared', () => {
  assert.deepEqual(collectLayerViolations('bridge', new Set(['main', 'renderer', 'preload', 'shared'])), [])
})

test('架构边界：main 不得导入 renderer 或 bridge', () => {
  assert.deepEqual(collectLayerViolations('main', new Set(['renderer', 'bridge'])), [])
})
