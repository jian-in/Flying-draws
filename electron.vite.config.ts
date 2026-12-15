import { cpSync, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'] as const
const PDFJS_MIME: Record<string, string> = {
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.icc': 'application/octet-stream'
}

// 构建时把 pdfjs-dist 离线资源（CMap、标准字体、wasm 解码器、ICC）拷进 out/renderer/pdfjs/，
// 不写进 src/renderer/public 避免误提交；开发模式通过中间件直接只读提供。
function pdfjsOfflineAssets(): Plugin {
  const srcRoot = resolve(__dirname, 'node_modules/pdfjs-dist')
  let outDir = resolve(__dirname, 'out/renderer')
  return {
    name: 'flying-draws-pdfjs-assets',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rawPath = (req.url || '').split('?')[0].replace(/^\/+/, '')
        const head = rawPath.split('/')[0]
        if (!PDFJS_ASSET_DIRS.includes(head as (typeof PDFJS_ASSET_DIRS)[number])) {
          next()
          return
        }
        const filePath = resolve(srcRoot, rawPath)
        const allowedBase = resolve(srcRoot, head) + sep
        if (!filePath.startsWith(allowedBase) || !existsSync(filePath) || !statSync(filePath).isFile()) {
          next()
          return
        }
        res.setHeader('Content-Type', PDFJS_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream')
        res.end(readFileSync(filePath))
      })
    },
    closeBundle() {
      for (const dir of PDFJS_ASSET_DIRS) {
        const from = resolve(srcRoot, dir)
        if (!existsSync(from)) continue
        cpSync(from, resolve(outDir, 'pdfjs', dir), { recursive: true })
      }
    }
  }
}

// 打包后的页面加一条 CSP：脚本只能来自应用自身，外部页面和注入内容无法执行脚本。
// 开发模式不加（Vite 的 HMR 需要内联脚本和 websocket）。
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  // Excalidraw 会把 esm.sh 列为字体的备用来源；本地字体优先，放行它只是避免控制台刷屏，不影响离线使用
  "font-src 'self' data: blob: https://esm.sh",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "media-src 'self' data: blob: https:",
  "frame-src https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

function contentSecurityPolicy(): Plugin {
  return {
    name: 'flying-draws-csp',
    apply: 'build',
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CONTENT_SECURITY_POLICY }, injectTo: 'head-prepend' }
    ]
  }
}

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    publicDir: resolve(__dirname, 'src/renderer/public'),
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html'), page: resolve(__dirname, 'src/renderer/page.html') }
      }
    },
    plugins: [react(), contentSecurityPolicy(), pdfjsOfflineAssets()]
  }
})
