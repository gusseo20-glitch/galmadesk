// Screenshots of every M6 screen state in light and dark, plus one contact sheet per screen.
//   node tools/preview/shell/shoot.mjs --out <dir> [--only home|settings|accept|indicator] [--lang es|en] [--skip-build]
// Output: <dir>/shots/<name>-<theme>.png and <dir>/sheet-<screen>.png. Exit code 1 when a page
// logged an error or a layout check failed.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ORIGIN, buildPreview, layoutProblems, openBrowser, openScreen, parseArgs } from './lib.mjs'

const MAIN = { width: 960, height: 640 }
const ACCEPT = { width: 440, height: 540 }
const IND = { width: 340, height: 150 }
const IND_COLLAPSED = { width: 340, height: 44 }
const IND_CHAT = { width: 340, height: 420 }

const fillId = (id) => async (page) => {
  await page.getByTestId('remote-id').fill(id)
}

/** name, screen, query, size, optional steps before the picture. */
const SHOTS = [
  { name: 'home', screen: 'home', query: { state: 'default' }, size: MAIN, steps: fillId('731204968') },
  {
    name: 'home-copied',
    screen: 'home',
    query: { state: 'default' },
    size: MAIN,
    steps: async (page) => {
      await fillId('731204968')(page)
      await page.getByTestId('copy-id').click()
      await page.waitForSelector('.toast')
    }
  },
  { name: 'home-empty', screen: 'home', query: { state: 'empty' }, size: MAIN },
  { name: 'home-firstrun', screen: 'home', query: { state: 'firstrun' }, size: MAIN },
  { name: 'home-unconfigured', screen: 'home', query: { state: 'unconfigured' }, size: MAIN },
  {
    name: 'home-unconfigured-url',
    screen: 'home',
    query: { state: 'unconfigured' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('setup-remote').click()
      await page.getByTestId('server-url-input').fill('wss://rdv.galmadesk.example')
    }
  },
  { name: 'home-connecting', screen: 'home', query: { state: 'connecting' }, size: MAIN },
  { name: 'home-offline', screen: 'home', query: { state: 'offline' }, size: MAIN, steps: fillId('731204968') },
  { name: 'home-offline-error', screen: 'home', query: { state: 'offline-error' }, size: MAIN },
  { name: 'home-replaced', screen: 'home', query: { state: 'replaced' }, size: MAIN },
  { name: 'home-paused', screen: 'home', query: { state: 'paused' }, size: MAIN },
  {
    name: 'home-notfound',
    screen: 'home',
    query: { state: 'notfound' },
    size: MAIN,
    steps: async (page) => {
      await fillId('731204986')(page)
      await page.getByTestId('connect').click()
      await page.waitForSelector('[data-testid="connect-error"]')
    }
  },
  { name: 'home-session', screen: 'home', query: { state: 'session' }, size: MAIN },
  { name: 'home-identity-error', screen: 'home', query: { state: 'identity-error' }, size: MAIN },
  { name: 'home-wayland', screen: 'home', query: { state: 'wayland' }, size: MAIN },
  { name: 'home-many', screen: 'home', query: { state: 'many' }, size: MAIN },
  {
    name: 'home-menu',
    screen: 'home',
    query: { state: 'default' },
    size: MAIN,
    steps: async (page) => {
      await page.locator('[data-testid="recent-row"]').first().locator('[aria-haspopup="menu"]').click()
      await page.waitForSelector('[role="menu"]')
    }
  },
  {
    name: 'home-rename',
    screen: 'home',
    query: { state: 'default' },
    size: MAIN,
    steps: async (page) => {
      await page.locator('[data-testid="recent-row"]').nth(2).focus()
      await page.keyboard.press('F2')
      await page.waitForSelector('[role="dialog"]')
    }
  },
  {
    name: 'home-favorites-search',
    screen: 'home',
    query: { state: 'default' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('recents-search').fill('zzz')
    }
  },
  { name: 'settings-general', screen: 'settings', query: { section: 'general' }, size: MAIN },
  { name: 'settings-security', screen: 'settings', query: { section: 'security', state: 'unattended' }, size: MAIN },
  {
    name: 'settings-security-2',
    screen: 'settings',
    query: { section: 'security', state: 'unattended' },
    size: MAIN,
    steps: async (page) => {
      await page.locator('.settings__pane').evaluate((pane) => pane.scrollTo(0, pane.scrollHeight))
    }
  },
  { name: 'settings-security-nopassword', screen: 'settings', query: { section: 'security' }, size: MAIN },
  {
    name: 'settings-password-dialog',
    screen: 'settings',
    query: { section: 'security' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('password-set').click()
      await page.getByTestId('password-new').fill('correcto-caballo-grapa')
      await page.getByTestId('password-repeat').fill('correcto-caballo-grapa')
      await page.getByTestId('password-new').focus()
    }
  },
  {
    name: 'settings-password-error',
    screen: 'settings',
    query: { section: 'security' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('password-set').click()
      await page.getByTestId('password-new').fill('corta')
      await page.getByTestId('password-save').click()
    }
  },
  {
    name: 'settings-known-devices',
    screen: 'settings',
    query: { section: 'security' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('known-manage').click()
      await page.waitForSelector('[data-testid="known-list"]')
    }
  },
  {
    name: 'settings-add-id',
    screen: 'settings',
    query: { section: 'security' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('blocklist-add').click()
      await page.getByTestId('add-id-input').fill('144870236')
    }
  },
  { name: 'settings-network', screen: 'settings', query: { section: 'network', state: 'unattended' }, size: MAIN },
  {
    name: 'settings-network-test',
    screen: 'settings',
    query: { section: 'network' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('server-test').click()
      await page.waitForSelector('[data-testid="server-test-result"]')
    }
  },
  {
    name: 'settings-network-ice',
    screen: 'settings',
    query: { section: 'network' },
    size: MAIN,
    steps: async (page) => {
      await page.getByTestId('ice-add').click()
      await page.getByTestId('ice-url').fill('turn:turn.galmadesk.example:3478')
      await page.getByTestId('ice-save').click()
    }
  },
  { name: 'settings-network-unconfigured', screen: 'settings', query: { section: 'network', state: 'unconfigured' }, size: MAIN },
  { name: 'settings-display', screen: 'settings', query: { section: 'display' }, size: MAIN },
  { name: 'settings-about', screen: 'settings', query: { section: 'about' }, size: MAIN },
  { name: 'incoming-unknown', screen: 'accept', query: { state: 'unknown' }, size: ACCEPT },
  { name: 'incoming-known', screen: 'accept', query: { state: 'known' }, size: ACCEPT },
  { name: 'incoming-keychanged', screen: 'accept', query: { state: 'keychanged' }, size: ACCEPT },
  { name: 'incoming-cancelled', screen: 'accept', query: { state: 'cancelled' }, size: ACCEPT },
  { name: 'incoming-nocontrol', screen: 'accept', query: { state: 'nocontrol' }, size: ACCEPT },
  { name: 'incoming-fresh', screen: 'accept', query: { state: 'fresh' }, size: ACCEPT },
  { name: 'indicator', screen: 'indicator', query: { state: 'expanded' }, size: IND },
  { name: 'indicator-view-only', screen: 'indicator', query: { state: 'viewonly' }, size: IND },
  { name: 'indicator-collapsed', screen: 'indicator', query: { state: 'collapsed' }, size: IND_COLLAPSED },
  { name: 'indicator-chat', screen: 'indicator', query: { state: 'chat' }, size: IND_CHAT },
  { name: 'indicator-chat-empty', screen: 'indicator', query: { state: 'chat-empty' }, size: IND_CHAT },
  { name: 'indicator-reconnecting', screen: 'indicator', query: { state: 'reconnecting' }, size: IND },
  { name: 'indicator-unknown-peer', screen: 'indicator', query: { state: 'unknown-peer' }, size: IND }
]

const args = parseArgs(process.argv)
const shotsDir = join(args.out, 'shots')
mkdirSync(shotsDir, { recursive: true })
const dist = args.skipBuild ? join(args.out, 'dist') : await buildPreview(args.out)
const { browser, serve } = await openBrowser(dist, shotsDir)
const failures = []
const done = []
try {
  for (const shot of SHOTS) {
    const family = shot.screen === 'accept' ? 'incoming' : shot.screen
    if (args.only && args.only !== shot.screen && args.only !== family) continue
    for (const theme of ['light', 'dark']) {
      const file = `${shot.name}-${theme}${args.lang === 'es' ? '' : `-${args.lang}`}.png`
      const { page, context } = await openScreen(browser, serve, { screen: shot.screen, theme, lang: args.lang, ...shot.query }, shot.size, { colorScheme: theme })
      try {
        if (shot.steps) await shot.steps(page)
        await page.waitForTimeout(250)
        await page.screenshot({ path: join(shotsDir, file) })
        for (const problem of [...page.problems, ...(await layoutProblems(page))]) failures.push(`${file}: ${problem}`)
        done.push({ file, family, width: shot.size.width, height: shot.size.height })
      } catch (error) {
        failures.push(`${file}: ${error.message.split('\n')[0]}`)
      } finally {
        await context.close()
      }
    }
  }

  // contact sheets: all pictures of one screen family on a grey page, like docs/design/mockups/sheets
  for (const family of [...new Set(done.map((entry) => entry.family))]) {
    const items = done.filter((entry) => entry.family === family)
    const scale = family === 'home' || family === 'settings' ? 0.5 : 1
    const columns = family === 'home' || family === 'settings' ? 4 : family === 'incoming' ? 4 : 4
    const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:16px;background:#8a8f8e;font:12px system-ui;color:#fff;display:grid;grid-template-columns:repeat(${columns},max-content);gap:14px;align-items:start}figure{margin:0}img{display:block}figcaption{margin-top:4px}</style>${items
      .map((entry) => `<figure><img src="${ORIGIN}/shots/${entry.file}" width="${entry.width * scale}" height="${entry.height * scale}"><figcaption>${entry.file}</figcaption></figure>`)
      .join('')}`
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 })
    await serve(context)
    const page = await context.newPage()
    await page.setContent(html, { waitUntil: 'load' })
    await page.waitForFunction(() => [...document.images].every((image) => image.complete))
    const sheet = join(args.out, `sheet-${family}${args.lang === 'es' ? '' : `-${args.lang}`}.png`)
    await page.screenshot({ path: sheet, fullPage: true })
    await context.close()
    console.log(`sheet: ${sheet}`)
  }
} finally {
  await browser.close()
}
writeFileSync(join(args.out, `problems-${args.lang}.txt`), failures.join('\n') + (failures.length ? '\n' : ''))
console.log(`${done.length} screenshots in ${shotsDir}`)
if (failures.length) {
  console.log(`${failures.length} problem(s):\n  ${failures.join('\n  ')}`)
  process.exitCode = 1
}
