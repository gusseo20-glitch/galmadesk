// Screenshots of every viewer state, in light and dark.
//   node tools/preview/viewer/shots.cjs [filter] [--lang=en] [--no-build]
// Output: $GALMA_PREVIEW_DIR/shots/<name>.<theme>.png (default: <tmp>/galmadesk-preview-viewer).
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { WORK, build, serve, launch } = require('./serve.cjs')

/** name -> query string (without theme/lang). */
const SHOTS = {
  'session-toolbar': 'state=connected&variant=shown',
  'session-hidden': 'state=connected&variant=hidden',
  'session-monitor': 'state=connected&popover=monitor&displays=3',
  'session-quality': 'state=connected&popover=quality&stats=1',
  'session-fit': 'state=connected&popover=fit',
  'session-keys': 'state=connected&popover=keys',
  'session-keys-text': 'state=connected&popover=keys&layout=diff',
  'session-info': 'state=connected&popover=info',
  'session-info-unknown': 'state=connected&popover=info&peer=unknown',
  'session-chat': 'state=connected&panel=chat&pinned=1',
  'session-files': 'state=connected&panel=files&pinned=1',
  'session-files-remote': 'state=connected&panel=files&filesTab=remote&pinned=1',
  'session-viewonly': 'state=connected&perms=&pinned=1',
  'session-noclip': 'state=connected&perms=control&pinned=1&panel=files',
  'session-original': 'state=connected&fit=original&pinned=1',
  'session-fill': 'state=connected&fit=fill&pinned=1',
  'session-firstframe': 'state=firstframe',
  'state-connecting': 'state=connecting',
  'state-connecting-unknown': 'state=connecting&peer=unknown',
  'state-establishing': 'state=establishing',
  'state-waiting': 'state=waiting',
  'state-waiting-nopw': 'state=waiting-nopw&peer=unknown',
  'state-password': 'state=password',
  'state-password-error': 'state=password-error',
  'state-password-locked': 'state=password-locked',
  'state-password-checking': 'state=password-checking',
  'state-password-only': 'state=password-only',
  'state-keychanged': 'state=keychanged',
  'state-reconnecting': 'state=reconnecting',
  'state-ended': 'state=ended',
  'state-ended-peer': 'state=ended-peer',
  'state-lost': 'state=lost',
  'state-rejected': 'state=rejected',
  'state-timeout': 'state=timeout',
  'state-offline': 'state=offline',
  'state-busy': 'state=busy',
  'state-security': 'state=security',
  'state-noretry': 'state=noretry'
}

async function main() {
  const args = process.argv.slice(2)
  const filter = args.find((arg) => !arg.startsWith('--')) || ''
  const lang = (args.find((arg) => arg.startsWith('--lang=')) || '--lang=es').slice(7)
  const size = (args.find((arg) => arg.startsWith('--size=')) || '--size=1280x800').slice(7).split('x').map(Number)
  const dist = args.includes('--no-build') ? path.join(WORK, 'dist') : build()
  const out = path.join(WORK, 'shots')
  fs.mkdirSync(out, { recursive: true })
  const { server, origin } = await serve(dist)
  const browser = await launch()
  const problems = []
  try {
    for (const [name, query] of Object.entries(SHOTS)) {
      if (!name.includes(filter)) continue
      for (const theme of ['light', 'dark']) {
        const page = await browser.newPage({ viewport: { width: size[0], height: size[1] }, colorScheme: theme })
        page.on('pageerror', (error) => problems.push(`${name}.${theme}: ${error.message}`))
        page.on('console', (message) => {
          if (message.type() === 'error') problems.push(`${name}.${theme}: console: ${message.text()}`)
        })
        await page.goto(`${origin}/?${query}&theme=${theme}&lang=${lang}`)
        await page.waitForSelector('.viewer[data-phase]:not([data-phase="loading"])')
        await page.waitForTimeout(650)
        const suffix = lang === 'es' ? '' : `.${lang}`
        await page.screenshot({ path: path.join(out, `${name}.${theme}${suffix}.png`) })
        await page.close()
      }
      process.stdout.write(`${name}\n`)
    }
  } finally {
    await browser.close()
    server.close()
  }
  if (problems.length > 0) {
    process.stdout.write(`\nPROBLEMS (${problems.length}):\n${problems.join('\n')}\n`)
    process.exitCode = 1
  } else process.stdout.write(`\nno page errors; screenshots in ${out}\n`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
