// Shared plumbing of the preview scripts: private Vite build, a browser that serves the build
// from memory-free disk routes (no dev server, no port), page helpers.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { build } from 'vite'

const here = fileURLToPath(new URL('.', import.meta.url))
export const ORIGIN = 'http://preview.galmadesk.test'
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' }

export function parseArgs(argv) {
  const args = { out: null, only: null, lang: 'es', skipBuild: false }
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') args.out = argv[++i]
    else if (arg === '--only') args.only = argv[++i]
    else if (arg === '--lang') args.lang = argv[++i]
    else if (arg === '--skip-build') args.skipBuild = true
    else throw new Error(`unknown argument ${arg}`)
  }
  args.out = resolve(args.out ?? join(here, '../../../artifacts/preview/shell'))
  mkdirSync(args.out, { recursive: true })
  return args
}

/** Builds the preview page into <out>/dist. */
export async function buildPreview(out) {
  const dist = join(out, 'dist')
  process.env.PREVIEW_OUT = dist
  process.env.PREVIEW_CACHE = join(out, '.vite')
  await build({ configFile: join(here, 'vite.config.ts') })
  return dist
}

/** Chromium whose requests to ORIGIN are answered from `dist` (and /shots/ from `shots`). */
export async function openBrowser(dist, shots) {
  const executablePath = process.env.PREVIEW_CHROMIUM ?? (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined)
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  const serve = async (context) => {
    await context.route(`${ORIGIN}/**`, async (route) => {
      const url = new URL(route.request().url())
      let path = decodeURIComponent(url.pathname)
      let root = dist
      if (shots && path.startsWith('/shots/')) {
        root = shots
        path = path.slice('/shots'.length)
      }
      if (path === '/') path = '/index.html'
      const file = normalize(join(root, path))
      if (!file.startsWith(root) || !existsSync(file)) return route.fulfill({ status: 404, body: 'not found' })
      return route.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? 'application/octet-stream', body: readFileSync(file) })
    })
  }
  return { browser, serve }
}

export function previewUrl(query) {
  return `${ORIGIN}/index.html?${new URLSearchParams(query).toString()}`
}

/** Opens one screen; resolves once React rendered something. Console errors are collected in `page.problems`. */
export async function openScreen(browser, serve, query, size, options = {}) {
  const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, colorScheme: options.colorScheme ?? 'light', locale: 'es-ES', timezoneId: 'Europe/Madrid' })
  await serve(context)
  const page = await context.newPage()
  const problems = []
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`)
  })
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`))
  await page.goto(previewUrl(query))
  await page.waitForSelector('#root > *', { timeout: 10_000 })
  page.problems = problems
  return { page, context }
}

/** Horizontal / vertical overflow of the document and elements whose text is cut without an ellipsis rule. */
export async function layoutProblems(page) {
  return page.evaluate(() => {
    const found = []
    const root = document.documentElement
    if (root.scrollWidth > window.innerWidth + 1) found.push(`document wider than the window (${root.scrollWidth} > ${window.innerWidth})`)
    if (document.body.scrollHeight > window.innerHeight + 1) found.push(`document taller than the window (${document.body.scrollHeight} > ${window.innerHeight})`)
    for (const element of document.querySelectorAll('button, .badge, .setting__label, h1, h2, h3, .field__label')) {
      if (element.closest('.truncate, .scroll-y, .settings__pane, .sr-only')) continue
      if (element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0 && getComputedStyle(element).display !== 'inline') {
        found.push(`clipped: <${element.tagName.toLowerCase()} class="${element.className}"> "${(element.textContent ?? '').trim().slice(0, 40)}"`)
      }
    }
    for (const element of document.querySelectorAll('button, input, select, textarea, [role="switch"]')) {
      const box = element.getBoundingClientRect()
      if (box.width === 0 || element.closest('.scroll-y, .settings__pane, .sr-only')) continue
      if (box.right > window.innerWidth - 1 || box.left < 1 || box.bottom > window.innerHeight) {
        found.push(`outside the window: <${element.tagName.toLowerCase()}> "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 30)}" (${Math.round(box.left)}..${Math.round(box.right)} x ..${Math.round(box.bottom)})`)
      }
    }
    for (const input of document.querySelectorAll('input.input')) {
      if (input.scrollWidth > input.clientWidth + 1) found.push(`input value clipped: #${input.id} "${input.value}"`)
    }
    return found
  })
}
