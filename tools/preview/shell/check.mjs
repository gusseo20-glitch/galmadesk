// Behaviour checks of the M6 screens in real Chromium against the fake bridge: keyboard, focus,
// what is sent to main. Complements the unit tests (logic) and shoot.mjs (looks).
//   node tools/preview/shell/check.mjs --out <dir> [--skip-build]
import { join } from 'node:path'
import { buildPreview, openBrowser, openScreen, parseArgs } from './lib.mjs'

const MAIN = { width: 960, height: 640 }
const ACCEPT = { width: 440, height: 540 }
const IND = { width: 340, height: 150 }

const args = parseArgs(process.argv)
const dist = args.skipBuild ? join(args.out, 'dist') : await buildPreview(args.out)
const { browser, serve } = await openBrowser(dist, null)
const results = []

const calls = (page, channel) => page.evaluate((name) => window.__preview.bridge.callsTo(name).map((entry) => entry[0]), channel)
const emit = (page, channel, ...payload) => page.evaluate(([name, values]) => window.__preview.bridge.emit(name, ...values), [channel, payload])
const activeTestId = (page) => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName ?? null)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

async function check(name, query, size, body) {
  const { page, context } = await openScreen(browser, serve, { lang: 'es', theme: 'light', ...query }, size)
  try {
    await body(page)
    expect(page.problems.length === 0, `page errors: ${page.problems.join(' | ')}`)
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error.message.split('\n')[0] })
  } finally {
    await context.close()
  }
}

try {
  await check('home: id field groups digits, keeps the caret, Enter connects', { screen: 'home' }, MAIN, async (page) => {
    const input = page.getByTestId('remote-id')
    await input.click()
    await page.keyboard.type('731204968')
    expect((await input.inputValue()) === '731 204 968', `value ${await input.inputValue()}`)
    // delete the 4th digit: caret goes back over the separator, the rest regroups
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('Backspace')
    expect((await input.inputValue()) === '731 049 68', `after delete ${await input.inputValue()}`)
    const caret = await input.evaluate((element) => element.selectionStart)
    expect(caret === 3 || caret === 4, `caret ${caret}`)
    await page.keyboard.type('2')
    expect((await input.inputValue()) === '731 204 968', `after retype ${await input.inputValue()}`)
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => window.__preview.bridge.callsTo('connect:start').length === 1)
    expect(same(await calls(page, 'connect:start'), [{ id: '731204968', viewOnly: false }]), 'connect:start arguments')
  })

  await check('home: an incomplete id and this device\'s own id are refused locally', { screen: 'home' }, MAIN, async (page) => {
    const input = page.getByTestId('remote-id')
    await input.fill('731 204')
    await page.getByTestId('connect').click()
    await page.waitForSelector('[data-testid="connect-error"]')
    expect((await input.getAttribute('aria-invalid')) === 'true', 'aria-invalid')
    await input.fill('482913057')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    expect((await calls(page, 'connect:start')).length === 0, 'nothing may be sent')
    await page.keyboard.press('Escape')
    expect((await input.inputValue()) === '', 'Esc clears the field')
  })

  await check('home: unknown id shows the error from main with role=alert', { screen: 'home', state: 'notfound' }, MAIN, async (page) => {
    await page.getByTestId('remote-id').fill('731204986')
    await page.getByTestId('connect').click()
    const error = page.getByTestId('connect-error')
    await error.waitFor()
    expect((await error.getAttribute('role')) === 'alert', 'role alert')
  })

  await check('home: copy sends the id to main; settings shortcut and Esc navigate', { screen: 'home' }, MAIN, async (page) => {
    await page.getByTestId('copy-id').click()
    expect(same(await calls(page, 'system:copyText'), [{ text: '482 913 057' }]), `copy ${JSON.stringify(await calls(page, 'system:copyText'))}`)
    await page.keyboard.press('Control+,')
    await page.waitForSelector('.settings__nav')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[data-testid="remote-id"]')
  })

  await check('home: row menu is keyboard operable and returns focus', { screen: 'home' }, MAIN, async (page) => {
    const more = page.locator('[data-testid="recent-row"]').first().locator('[aria-haspopup="menu"]')
    await more.focus()
    await page.keyboard.press('Enter')
    await page.waitForSelector('[role="menu"]')
    const first = await page.evaluate(() => document.activeElement?.textContent)
    await page.keyboard.press('ArrowDown')
    const second = await page.evaluate(() => document.activeElement?.textContent)
    expect(first !== second && (await page.evaluate(() => document.activeElement?.getAttribute('role'))) === 'menuitem', `roving focus (${first} / ${second})`)
    await page.keyboard.press('End')
    await page.keyboard.press('ArrowDown')
    expect((await page.evaluate(() => document.activeElement?.textContent)) === first, 'wraps to the first item')
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="menu"]', { state: 'detached' })
    expect(await more.evaluate((element) => element === document.activeElement), 'focus back on the menu button')
    // view-only connection from the menu
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: 'Conectar solo para ver' }).click()
    await page.waitForFunction(() => window.__preview.bridge.callsTo('connect:start').length === 1)
    expect(same(await calls(page, 'connect:start'), [{ id: '731204968', viewOnly: true }]), 'view-only connect')
  })

  await check('home: rename dialog traps focus, saves, and returns focus to the row', { screen: 'home' }, MAIN, async (page) => {
    const row = page.locator('[data-testid="recent-row"]').nth(2)
    await row.focus()
    await page.keyboard.press('F2')
    await page.waitForSelector('[role="dialog"]')
    expect((await activeTestId(page)) === 'rename-input', `initial focus ${await activeTestId(page)}`)
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab')
      expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null), `focus left the dialog after ${i + 1} tabs`)
    }
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="dialog"]', { state: 'detached' })
    expect(await row.evaluate((element) => element === document.activeElement), 'focus back on the row')
    await page.keyboard.press('F2')
    await page.getByTestId('rename-input').fill('Andrés (oficina)')
    await page.keyboard.press('Enter')
    await page.waitForSelector('[role="dialog"]', { state: 'detached' })
    expect(same(await calls(page, 'peers:update'), [{ id: '218640775', alias: 'Andrés (oficina)' }]), `peers:update ${JSON.stringify(await calls(page, 'peers:update'))}`)
    await page.getByText('Andrés (oficina)').waitFor()
  })

  await check('home: without a server nothing can be connected; local server is one click', { screen: 'home', state: 'unconfigured' }, MAIN, async (page) => {
    expect(await page.getByTestId('connect').isDisabled(), 'connect disabled')
    await page.getByTestId('setup-local').click()
    await page.waitForSelector('[data-testid="my-id"]')
    expect(same(await calls(page, 'config:update'), [{ network: { localServer: { enabled: true } } }]), `config:update ${JSON.stringify(await calls(page, 'config:update'))}`)
  })

  await check('settings: unattended password needs 10 characters and both fields equal', { screen: 'settings', section: 'security' }, MAIN, async (page) => {
    await page.getByTestId('password-set').click()
    await page.getByTestId('password-new').fill('corta')
    await page.getByTestId('password-save').click()
    await page.waitForSelector('[role="dialog"] [role="alert"]')
    await page.getByTestId('password-new').fill('correcto-caballo')
    await page.getByTestId('password-repeat').fill('correcto-cabalIo')
    await page.getByTestId('password-save').click()
    await page.waitForTimeout(100)
    expect((await calls(page, 'security:setUnattendedPassword')).length === 0, 'nothing may be sent while the form is invalid')
    await page.getByTestId('password-repeat').fill('correcto-caballo')
    await page.getByTestId('password-save').click()
    await page.waitForSelector('[role="dialog"]', { state: 'detached' })
    expect(same(await calls(page, 'security:setUnattendedPassword'), [{ password: 'correcto-caballo' }]), 'password sent once')
    await page.getByTestId('password-change').waitFor()
    expect(!(await page.content()).includes('correcto-caballo'), 'the password must not stay in the page')
  })

  await check('settings: changes are sent as patches; sections switch with arrow keys', { screen: 'settings', section: 'general' }, MAIN, async (page) => {
    await page.getByRole('radio', { name: 'Oscuro' }).click()
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    expect(same(await calls(page, 'config:update'), [{ general: { theme: 'dark' } }]), `config:update ${JSON.stringify(await calls(page, 'config:update'))}`)
    await page.locator('.settings__nav [aria-current="page"]').focus()
    await page.keyboard.press('ArrowDown')
    await page.getByRole('heading', { name: 'Seguridad' }).waitFor()
    expect(!(await page.locator('body').innerText()).toLowerCase().includes('audio'), 'no audio permission in v1')
    expect(!(await page.locator('body').innerText()).toLowerCase().includes('actualizaci'), 'no update check in v1')
  })

  await check('settings: server test reports the result; an invalid url is not saved', { screen: 'settings', section: 'network' }, MAIN, async (page) => {
    await page.getByTestId('server-test').click()
    await page.getByTestId('server-test-result').waitFor()
    const input = page.getByTestId('server-url')
    await input.fill('http://not-a-websocket')
    await input.blur()
    await page.waitForTimeout(150)
    const sent = await calls(page, 'config:update')
    expect(sent.every((patch) => patch.network?.serverUrl !== 'http://not-a-websocket') || (await page.locator('[role="alert"]').count()) > 0, 'invalid url accepted silently')
  })

  await check('accept: Reject has the focus, Accept is inert until armed', { screen: 'accept', state: 'fresh' }, ACCEPT, async (page) => {
    expect((await activeTestId(page)) === 'reject', `default focus ${await activeTestId(page)}`)
    const accept = page.getByTestId('accept')
    expect((await accept.getAttribute('aria-disabled')) === 'true', 'accept must start disabled')
    await accept.evaluate((element) => element.click())
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(100)
    expect((await calls(page, 'accept:respond')).length === 0, 'nothing may be sent before the arm delay')
    await page.waitForFunction(() => document.querySelector('[data-testid="accept"]')?.getAttribute('aria-disabled') !== 'true', null, { timeout: 3000 })
    expect((await activeTestId(page)) === 'reject', 'focus must not move to Accept')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => window.__preview.bridge.callsTo('accept:respond').length === 1)
    expect((await calls(page, 'accept:respond'))[0].accept === false, 'Enter on the default button rejects')
  })

  await check('accept: the chosen permissions are what is sent', { screen: 'accept', state: 'unknown' }, ACCEPT, async (page) => {
    expect((await page.getByRole('switch', { name: 'Ver la pantalla' }).getAttribute('aria-disabled')) === 'true', 'view is fixed')
    await page.getByRole('switch', { name: 'Transferir archivos' }).click()
    await page.getByRole('switch', { name: 'Controlar ratón y teclado' }).click()
    expect((await page.getByText('Recordar estos permisos').count()) === 0, 'remember is not offered to an unknown device')
    expect((await page.getByTestId('sas').innerText()).includes('482 913'), 'security code shown')
    await page.getByTestId('accept').click()
    await page.waitForFunction(() => window.__preview.bridge.callsTo('accept:respond').length === 1)
    expect(same(await calls(page, 'accept:respond'), [{ sessionId: 'sess-in-1', accept: true, permissions: { control: false, clipboard: true, files: true }, remember: false }]), `sent ${JSON.stringify(await calls(page, 'accept:respond'))}`)
  })

  await check('accept: Esc and the close button reject; key change starts with everything off', { screen: 'accept', state: 'keychanged' }, ACCEPT, async (page) => {
    for (const name of ['Controlar ratón y teclado', 'Sincronizar el portapapeles', 'Transferir archivos']) {
      expect((await page.getByRole('switch', { name }).getAttribute('aria-checked')) === 'false', `${name} must start off`)
    }
    expect((await page.getByText('Recordar estos permisos').count()) === 0, 'no remember for a changed key')
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => window.__preview.bridge.callsTo('accept:respond').length === 1)
    expect((await calls(page, 'accept:respond'))[0].accept === false, 'Esc rejects')
  })

  await check('accept: control cannot be granted when the device cannot inject input', { screen: 'accept', state: 'nocontrol' }, ACCEPT, async (page) => {
    const control = page.getByRole('switch', { name: 'Controlar ratón y teclado' })
    await control.click({ force: true })
    expect((await control.getAttribute('aria-checked')) === 'false', 'control stays off')
    await page.getByTestId('accept').click()
    await page.waitForFunction(() => window.__preview.bridge.callsTo('accept:respond').length === 1)
    expect((await calls(page, 'accept:respond'))[0].permissions.control === false, 'control not sent')
  })

  await check('accept: a cancelled or expired request cannot be answered', { screen: 'accept', state: 'unknown' }, ACCEPT, async (page) => {
    await emit(page, 'accept:state', { sessionId: 'sess-in-1', status: 'expired' })
    await page.getByTestId('accept-closed').waitFor()
    await page.getByTestId('accept').click({ force: true })
    await page.keyboard.press('Control+Enter')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(100)
    expect((await calls(page, 'accept:respond')).length === 0, 'nothing may be sent once the request is over')
  })

  await check('indicator: toggles revoke at once, Disconnect ends the session', { screen: 'indicator', state: 'expanded' }, IND, async (page) => {
    const control = page.getByRole('button', { name: 'Controlar ratón y teclado' })
    await control.click()
    await page.waitForFunction(() => window.__preview.bridge.callsTo('sessions:setPermissions').length === 1)
    expect(same(await calls(page, 'sessions:setPermissions'), [{ sessionId: 'sess-host-1', permissions: { control: false, clipboard: true, files: false } }]), 'setPermissions arguments')
    expect((await control.getAttribute('aria-pressed')) === 'false', 'toggle shows off')
    await page.getByText('solo ve la pantalla').waitFor()
    await page.getByTestId('collapse').click()
    await page.getByTestId('disconnect').click()
    expect(same(await calls(page, 'indicator:setLayout'), [{ layout: 'collapsed' }]), 'layout reported to main')
    expect(same(await calls(page, 'sessions:end'), [{ sessionId: 'sess-host-1' }]), 'sessions:end')
  })

  await check('indicator: a message from the viewer opens the chat; Enter sends, Esc goes back', { screen: 'indicator', state: 'expanded' }, { width: 340, height: 420 }, async (page) => {
    await emit(page, 'chat:message', { sessionId: 'sess-host-1', message: { id: 'r9', from: 'remote', text: '¿Me dejas el control?', ts: Date.now() } })
    await page.getByTestId('chat').waitFor()
    await page.getByText('¿Me dejas el control?').waitFor()
    expect(same(await calls(page, 'indicator:setLayout'), [{ layout: 'chat' }]), 'chat layout requested')
    await page.getByTestId('chat-input').fill('Sí, un momento')
    await page.keyboard.press('Enter')
    await page.getByText('Sí, un momento').waitFor()
    expect(same(await calls(page, 'chat:send'), [{ sessionId: 'sess-host-1', text: 'Sí, un momento' }]), 'chat:send arguments')
    expect((await page.getByTestId('chat-input').inputValue()) === '', 'input cleared')
    expect(await page.getByTestId('disconnect').isVisible(), 'Disconnect stays visible in the chat layout')
    await page.keyboard.press('Escape')
    await page.getByTestId('chat').waitFor({ state: 'detached' })
  })

  await check('english: the same screens render without Spanish leftovers in the chrome', { screen: 'accept', state: 'known', lang: 'en' }, ACCEPT, async (page) => {
    const text = await page.locator('body').innerText()
    expect(text.includes('Accept') && text.includes('Known device') && text.includes('Connection request'), `unexpected text: ${text.slice(0, 120)}`)
    for (const spanish of ['Rechazar', 'Aceptar', 'Solicitud', 'Equipo conocido', 'Ver la pantalla']) expect(!text.includes(spanish), `Spanish text in the English dialog: ${spanish}`)
    expect((await page.evaluate(() => document.documentElement.lang)) === 'en', 'html lang')
  })
} finally {
  await browser.close()
}

for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.ok ? '' : `\n       ${result.error}`}`)
const failed = results.filter((result) => !result.ok).length
console.log(`${results.length - failed}/${results.length} checks passed`)
if (failed) process.exitCode = 1
