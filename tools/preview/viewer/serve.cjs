// Shared by shots.cjs and verify-input.cjs: build the preview into a directory outside the checkout,
// serve it on an ephemeral loopback port and open the pre-installed Chromium.
'use strict'
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '../../..')
const WORK = process.env.GALMA_PREVIEW_DIR || path.join(os.tmpdir(), 'galmadesk-preview-viewer')
const CHROMIUM = process.env.GALMA_CHROMIUM || '/opt/pw-browsers/chromium'
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' }

function build() {
  const outDir = path.join(WORK, 'dist')
  const result = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'build', '-c', path.join(__dirname, 'vite.config.ts'), '--outDir', outDir], {
    cwd: ROOT,
    stdio: 'inherit'
  })
  if (result.status !== 0) throw new Error('vite build failed')
  return outDir
}

function serve(dir) {
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://x').pathname)
    const file = path.join(dir, name === '/' ? 'index.html' : name)
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' })
    fs.createReadStream(file).pipe(response)
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` })))
}

async function launch() {
  const { chromium } = require('playwright')
  return chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] })
}

module.exports = { ROOT, WORK, build, serve, launch }
