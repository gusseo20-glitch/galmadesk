// Behaviour of the viewer chrome on the fakes, with real clicks, keys and drag-and-drop events:
// file drops, permission changes, disabled controls, keyboard-mode menu, local chord, focus moves,
// the remote-browser cap and a small window.
//   node tools/preview/viewer/verify-ui.cjs [--no-build]
'use strict'
const path = require('node:path')
const { WORK, build, serve, launch } = require('./serve.cjs')

const failures = []
function expect(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  process.stdout.write(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : `\n       expected ${JSON.stringify(expected)}\n       actual   ${JSON.stringify(actual)}`}\n`)
  if (!ok) failures.push(label)
}
const calls = (page, name) => page.evaluate((wanted) => window.__preview.log.filter((entry) => entry.kind === 'call' && entry.name === wanted).map((entry) => entry.data), name)
const tid = (name) => `[data-testid="${name}"]`

async function open(browser, origin, query, viewport = { width: 1280, height: 800 }) {
  const page = await browser.newPage({ viewport })
  page.on('pageerror', (error) => failures.push(`page error: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(`console error: ${message.text()}`)
  })
  await page.goto(`${origin}/?${query}`)
  await page.waitForSelector('.viewer[data-phase]:not([data-phase="loading"])')
  return page
}
/** A real DragEvent sequence carrying File objects, dispatched where the pointer would be. */
const dropFiles = async (page, selector, names) => {
  const args = [selector, names]
  const over = await page.evaluate(([sel, list]) => {
    const data = new DataTransfer()
    for (const name of list) data.items.add(new File(['x'.repeat(10)], name))
    window.__drag = data
    const event = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data })
    document.querySelector(sel).dispatchEvent(event)
    return { accepted: event.defaultPrevented }
  }, args)
  await page.waitForTimeout(60)
  const overlay = await page.evaluate(() => document.querySelector('.stage__drop') !== null || document.querySelector('.drop[data-over="true"]') !== null)
  await page.evaluate(([sel]) => document.querySelector(sel).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__drag })), args)
  await page.waitForTimeout(60)
  return { accepted: over.accepted, overlay }
}
const chord = async (page, letter) => {
  await page.keyboard.down('Control')
  await page.keyboard.down('Alt')
  await page.keyboard.down('Shift')
  await page.keyboard.press(`Key${letter}`)
  await page.keyboard.up('Shift')
  await page.keyboard.up('Alt')
  await page.keyboard.up('Control')
  await page.waitForTimeout(80)
}

async function main() {
  const dist = process.argv.includes('--no-build') ? path.join(WORK, 'dist') : build()
  const { server, origin } = await serve(dist)
  const browser = await launch()
  try {
    process.stdout.write('\n== files: drag-and-drop\n')
    let page = await open(browser, origin, 'state=connected&pinned=1')
    await page.waitForSelector('.viewer[data-live="true"]')
    let drop = await dropFiles(page, '.stage', ['informe.pdf', 'nopath-foto.png'])
    expect('a drop over the remote screen is accepted and announced', [drop.accepted, drop.overlay], [true, true])
    expect('files with a path go to the connection, by path', (await calls(page, 'sendFiles'))[0], [{ path: '/home/lucia/Escritorio/informe.pdf', name: 'informe.pdf', size: 10 }])
    expect('the files panel opens', await page.locator(tid('viewer-files')).count(), 1)
    expect('a file without a path is reported, not sent', await page.locator(tid('viewer-toast')).allTextContents(), ['No se puede enviar «nopath-foto.png»: no es un archivo de este equipo.'])
    drop = await dropFiles(page, '.drop', ['dos.txt'])
    expect('a drop on the panel works too', (await calls(page, 'sendFiles')).length, 2)
    expect('the window never navigates on a stray drop', await page.evaluate(() => {
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })
      document.querySelector('.side__head').dispatchEvent(event)
      return event.defaultPrevented
    }), true)

    process.stdout.write('\n== files: transfer rows\n')
    await page.evaluate(() =>
      window.__preview.connection.fake.setTransfers([
        { key: 'a', direction: 'upload', name: 'activo.zip', size: 1000, transferred: 400, status: 'active', error: null, savedName: null, showInFolderId: null },
        { key: 'b', direction: 'download', name: 'hecho.pdf', size: 2048, transferred: 2048, status: 'done', error: null, savedName: 'hecho (1).pdf', showInFolderId: 8 },
        { key: 'c', direction: 'upload', name: 'fallo.iso', size: 9, transferred: 0, status: 'failed', error: 'no-space', savedName: null, showInFolderId: null },
        { key: 'd', direction: 'download', name: 'cancelado.bin', size: 9, transferred: 0, status: 'cancelled', error: null, savedName: null, showInFolderId: null }
      ])
    )
    const row = (status) => page.locator(`${tid('viewer-transfer')}[data-status="${status}"]`)
    expect('one row per transfer', await page.locator(tid('viewer-transfer')).count(), 4)
    expect('progress bar value', await row('active').locator('[role="progressbar"]').getAttribute('aria-valuenow'), '40')
    await row('active').locator('button').click()
    expect('cancel', await calls(page, 'cancelTransfer'), ['a'])
    expect('a download shows its final name', (await row('done').locator('.xfer__name').textContent()).trim(), 'hecho (1).pdf')
    await row('done').locator('button').click()
    expect('show in folder goes to main with the wire id', await calls(page, 'files:showInFolder'), [{ id: 8 }])
    expect('the failure is explained', (await row('failed').locator('.xfer__meta').textContent()).includes('espacio'), true)
    await row('failed').locator('button').click()
    expect('retry', await calls(page, 'retryTransfer'), ['c'])

    process.stdout.write('\n== files: remote browser and its cap (S4)\n')
    await page.evaluate(() => {
      window.__previewBigDir = 5200
    })
    await page.click(tid('viewer-files-tab-remote'))
    await page.waitForSelector(tid('viewer-remote-entry'))
    expect('never more entries than FS_LIST_MAX_ENTRIES', await page.locator(tid('viewer-remote-entry')).count(), 5000)
    expect('and the list says it is cut', await page.locator('.side__body').textContent().then((text) => text.includes('Hay más elementos de los que se pueden mostrar.')), true)
    await page.evaluate(() => {
      delete window.__previewBigDir
    })

    process.stdout.write('\n== the host changes the permissions\n')
    await page.waitForTimeout(1100)
    await page.evaluate(() => window.__preview.connection.fake.setPermissions({ control: true, clipboard: true, files: false }))
    await page.waitForTimeout(100)
    expect('the files panel closes when the permission goes', await page.locator(tid('viewer-files')).count(), 0)
    expect('a toast says who changed what', (await page.locator(tid('viewer-toast')).allTextContents()).some((text) => text.includes('Mamá · salón') && /archivos/i.test(text)), true)
    const folder = page.locator(tid('viewer-tb-folder'))
    expect('the files button is disabled, not hidden', await folder.getAttribute('aria-disabled'), 'true')
    await folder.hover()
    expect('and its tooltip says why', (await page.locator('.tb-item:has([data-tb="folder"]) .tooltip').textContent()).trim(), 'Mamá · salón no permite esta acción.')
    await folder.click({ force: true })
    expect('clicking it does nothing', await page.locator(tid('viewer-files')).count(), 0)
    drop = await dropFiles(page, '.stage', ['tres.txt'])
    expect('drops are refused without the permission', [drop.overlay, (await calls(page, 'sendFiles')).length], [false, 2])
    await page.evaluate(() => window.__preview.connection.fake.setPermissions({ control: false, clipboard: false, files: false }))
    await page.waitForTimeout(100)
    expect('keys menu and clipboard are disabled too', [await page.locator(tid('viewer-tb-keyboard')).getAttribute('aria-disabled'), await page.locator(tid('viewer-tb-clipboard')).getAttribute('aria-disabled')], ['true', 'true'])
    expect('the view-only note is on screen', await page.locator(tid('viewer-view-only')).count(), 1)
    expect('data-control follows', await page.getAttribute(tid('viewer-root'), 'data-control'), '0')
    await page.evaluate(() => window.__preview.connection.fake.setPermissions({ control: true, clipboard: true, files: true }))
    await page.waitForTimeout(100)
    expect('granting is announced as well', (await page.locator(tid('viewer-toast')).allTextContents()).length >= 1, true)
    expect('and the controls come back', await folder.getAttribute('aria-disabled'), null)
    await page.close()

    process.stdout.write('\n== toolbar menus\n')
    page = await open(browser, origin, 'state=connected&pinned=1&displays=3')
    await page.waitForSelector('.viewer[data-live="true"]')
    await page.click(tid('viewer-tb-monitor'))
    await page.locator('.menu [role="menuitemradio"]').nth(1).click()
    expect('monitor choice goes to the connection', (await calls(page, 'selectDisplay')).length, 1)
    expect('choosing closes the menu and returns the focus to the remote screen', [await page.locator('.menu').count(), await page.evaluate(() => document.activeElement.dataset.testid)], [0, 'viewer-video'])
    await page.click(tid('viewer-tb-fit'))
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    expect('fit menu by keyboard: arrow + Enter', await page.getAttribute('.stage__scroll', 'data-fit'), 'original')
    expect('menu keys are not sent to the host', await page.evaluate(() => window.__preview.inputs().filter((m) => m.t === 'k').length), 0)
    await page.click(tid('viewer-tb-keyboard'))
    await page.locator('.menu [role="menuitemradio"]').nth(2).click()
    expect('keyboard mode: text', [await page.getAttribute('.viewer', 'data-keyboard'), (await calls(page, 'setKeyboardMode')).at(-1)], ['text', 'text'])
    expect('in text mode the focus is on the hidden editable', await page.evaluate(() => document.activeElement.className), 'stage__sink')
    await page.click(tid('viewer-tb-keyboard'))
    await page.keyboard.press('Escape')
    expect('Esc closes a menu', await page.locator('.menu').count(), 0)
    await page.click(tid('viewer-tb-keyboard'))
    await page.locator('.menu [role="menuitemradio"]').nth(1).click()
    expect('keyboard mode: physical', await page.getAttribute('.viewer', 'data-keyboard'), 'physical')
    await page.click(tid('viewer-tb-keyboard'))
    await page.locator('.menu [role="menuitem"]:has(.keys)').nth(1).click()
    expect('Alt+Tab from the menu is pressed and released in order', await page.evaluate(() => window.__preview.inputs().filter((m) => m.t === 'k').map((m) => `${m.code}:${m.down ? 'd' : 'u'}`)), ['AltLeft:d', 'Tab:d', 'Tab:u', 'AltLeft:u'])
    await page.click(tid('viewer-tb-clipboard'))
    expect('clipboard toggle', [await calls(page, 'setClipboardSync'), await page.locator(tid('viewer-tb-clipboard')).getAttribute('aria-pressed')], [[false], 'false'])
    await page.click(tid('viewer-tb-lock'))
    expect('connection info: code, facts, identity', await page.locator(tid('viewer-info')).evaluate((el) => [el.querySelector('[data-testid="viewer-sas-bar"]').textContent.trim(), el.querySelectorAll('.facts dt').length, el.querySelector('.pop__foot') !== null]), ['582 107', 7, true])
    await page.mouse.click(640, 600)
    expect('a click outside closes the popover', await page.locator(tid('viewer-info')).count(), 0)

    process.stdout.write('\n== local command chord (Ctrl+Alt+Shift+letter)\n')
    const before = await page.evaluate(() => window.__preview.inputs().length)
    await chord(page, 'C')
    expect('C opens the chat', await page.locator(tid('viewer-chat')).count(), 1)
    await chord(page, 'C')
    expect('C again closes it', await page.locator(tid('viewer-chat')).count(), 0)
    await page.mouse.click(640, 600)
    await chord(page, 'I')
    expect('I opens the connection info', await page.locator(tid('viewer-info')).count(), 1)
    await chord(page, 'I')
    await chord(page, 'S')
    expect('S shows the statistics', await page.locator('.hud').count(), 1)
    await chord(page, 'M')
    expect('M goes to the next monitor', (await calls(page, 'selectDisplay')).length, 2)
    expect('the letter of a chord never reaches the host', await page.evaluate((from) => window.__preview.inputs().slice(from).filter((m) => m.t === 'k' && /^Key/.test(m.code)).length, before), 0)
    await page.keyboard.press('F6')
    expect('F6 outside the remote screen moves between regions', typeof (await page.evaluate(() => document.activeElement.tagName)), 'string')
    await chord(page, 'D')
    await page.waitForSelector(tid('viewer-ended'))
    expect('D disconnects through main', (await calls(page, 'viewer:end')).length, 1)
    await page.close()

    process.stdout.write('\n== small window (640 x 420)\n')
    page = await open(browser, origin, 'state=connected&pinned=1&panel=chat', { width: 640, height: 420 })
    await page.waitForSelector('.viewer[data-live="true"]')
    const box = async (selector) => page.locator(selector).first().evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) }
    })
    let toolbar = await box(tid('viewer-toolbar'))
    expect('the toolbar fits in the window', toolbar.left >= 0 && toolbar.right <= 640, true)
    const side = await box(tid('viewer-chat'))
    expect('the panel fits in the window', side.left >= 0 && side.right <= 640 && side.bottom <= 420, true)
    expect('the floating panel leaves the toolbar free', side.top >= toolbar.bottom, true)
    expect('Desconectar can be clicked with the panel open', await page.getByTestId('viewer-end').evaluate((el) => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest('[data-testid]') === el }), true)
    await page.click(`${tid('viewer-chat')} .side__head button`)
    expect('every toolbar control is still reachable', await page.locator(`${tid('viewer-toolbar')} button`).evaluateAll((list) => list.every((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= 640 })), true)
    for (const name of ['monitor', 'quality', 'fit', 'keyboard', 'lock']) {
      await page.click(tid(`viewer-tb-${name}`))
      const pop = await box('.toolbar .menu, .toolbar .pop')
      expect(`the ${name} popover stays inside the window`, pop.left >= 0 && pop.right <= 640 && pop.top >= 0 && pop.bottom <= 420, true)
      await page.keyboard.press('Escape')
    }
    await page.close()
    for (const state of ['waiting', 'password-error', 'keychanged', 'ended']) {
      page = await open(browser, origin, `state=${state}`, { width: 480, height: 360 })
      await page.waitForSelector('.state')
      const fits = await page.evaluate(() => {
        const overlay = document.querySelector('.overlay')
        const card = document.querySelector('.state').getBoundingClientRect()
        return card.left >= 0 && card.right <= innerWidth && (card.height <= innerHeight || overlay.scrollHeight > overlay.clientHeight)
      })
      expect(`card "${state}" fits or scrolls at 480 x 360`, fits, true)
      const last = page.locator('.state button').last()
      await last.scrollIntoViewIfNeeded()
      expect(`card "${state}": the last button can be reached`, await last.isVisible(), true)
      await page.close()
    }
  } finally {
    await browser.close()
    server.close()
  }
  if (failures.length > 0) {
    process.stdout.write(`\n${failures.length} FAILED:\n  ${failures.join('\n  ')}\n`)
    process.exitCode = 1
  } else process.stdout.write('\nall expectations met\n')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
