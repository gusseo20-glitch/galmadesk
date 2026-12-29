// Drives the preview with real Chromium input events (Playwright keyboard and mouse API) and prints
// what the viewer would send to the host. Exits non-zero when an expectation fails.
//   node tools/preview/viewer/verify-input.cjs [--no-build]
'use strict'
const path = require('node:path')
const { WORK, build, serve, launch } = require('./serve.cjs')

const failures = []
const compact = (message) => {
  if (message.t === 'k') return `k ${message.down ? 'down' : 'up  '} ${message.code}${message.repeat ? ' repeat' : ''} mods=${message.mods}`
  if (message.t === 'x') return `x ${JSON.stringify(message.s)}`
  if (message.t === 'b') return `b ${message.b} ${message.down ? 'down' : 'up'} @${message.x.toFixed(5)},${message.y.toFixed(5)}`
  if (message.t === 'm') return `m @${message.x.toFixed(5)},${message.y.toFixed(5)}`
  if (message.t === 'w') return `w dx=${message.dx} dy=${message.dy} @${message.x.toFixed(5)},${message.y.toFixed(5)}`
  return message.t
}

async function open(browser, origin, query, viewport = { width: 1280, height: 800 }) {
  const page = await browser.newPage({ viewport })
  page.on('pageerror', (error) => failures.push(`page error: ${error.message}`))
  await page.addInitScript(() => {
    window.__lock = []
    if (navigator.keyboard) {
      const lock = navigator.keyboard.lock.bind(navigator.keyboard)
      navigator.keyboard.lock = (codes) => {
        window.__lock.push(codes === undefined ? 'lock()' : `lock(${codes.join(',')})`)
        return lock(codes).catch((error) => {
          window.__lock.push(`lock rejected: ${error.name}`)
        })
      }
      const unlock = navigator.keyboard.unlock.bind(navigator.keyboard)
      navigator.keyboard.unlock = () => {
        window.__lock.push('unlock()')
        unlock()
      }
    } else window.__lock.push('navigator.keyboard missing')
  })
  await page.goto(`${origin}/?${query}`)
  await page.waitForSelector('.viewer[data-live="true"]')
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video !== null && video.videoWidth > 0
  })
  return page
}

/** Runs `action`, waits for the frame-coalesced messages and returns what was sent meanwhile. */
async function sent(page, action) {
  const before = await page.evaluate(() => window.__preview.log.length)
  await action()
  await page.waitForTimeout(80)
  const entries = await page.evaluate((from) => window.__preview.log.slice(from), before)
  return entries
}
const inputsOf = (entries) => entries.filter((entry) => entry.kind === 'input').map((entry) => compact(entry.data))

function section(title) {
  process.stdout.write(`\n== ${title}\n`)
}
function show(label, lines) {
  process.stdout.write(`  ${label}\n${lines.map((line) => `      ${line}`).join('\n')}${lines.length ? '\n' : '      (nothing)\n'}`)
}
function expect(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    failures.push(`${label}\n      expected ${e}\n      actual   ${a}`)
    process.stdout.write(`  FAIL ${label}\n`)
  } else process.stdout.write(`  ok   ${label}\n`)
}
function expectTrue(label, value) {
  expect(label, Boolean(value), true)
}

async function main() {
  const dist = process.argv.includes('--no-build') ? path.join(WORK, 'dist') : build()
  const { server, origin } = await serve(dist)
  const browser = await launch()
  try {
    // ------------------------------------------------------------------ pointer
    section('pointer: 1280x800 window, 1920x1080 remote screen, fit to window (picture at y=40..760)')
    let page = await open(browser, origin, 'state=connected&variant=hidden&layout=same&displays=1')
    let entries = await sent(page, () => page.mouse.move(640, 400))
    show('move to the centre', inputsOf(entries))
    expect('the centre of window pixel (640,400) inside the 1280x720 picture', inputsOf(entries), ['m @0.50039,0.50069'])
    entries = await sent(page, async () => {
      await page.mouse.move(0, 40)
      await page.mouse.down()
      await page.mouse.up()
    })
    show('click on the top-left pixel of the picture', inputsOf(entries))
    expect('first pixel: its centre, so it lands on host pixel 0', inputsOf(entries), ['m @0.00039,0.00069', 'b 0 down @0.00039,0.00069', 'b 0 up @0.00039,0.00069'])
    entries = await sent(page, async () => {
      await page.mouse.move(1279, 759)
      await page.mouse.down({ button: 'right' })
      await page.mouse.up({ button: 'right' })
    })
    show('right click on the bottom-right pixel', inputsOf(entries))
    expect('last pixel stays inside the screen; right button is 2', inputsOf(entries), ['m @0.99961,0.99931', 'b 2 down @0.99961,0.99931', 'b 2 up @0.99961,0.99931'])
    entries = await sent(page, async () => {
      await page.mouse.move(600, 20)
      await page.mouse.down()
      await page.mouse.up()
    })
    show('click on the letterbox bar above the picture', inputsOf(entries))
    expect('presses on the bars are not sent', inputsOf(entries).filter((line) => line.startsWith('b')), [])
    entries = await sent(page, async () => {
      await page.mouse.move(300, 300)
      await page.mouse.down()
      await page.mouse.move(300, 10)
      await page.mouse.up()
    })
    show('drag from the picture onto the bar, release there', inputsOf(entries))
    expectTrue('a drag that leaves the picture is clamped and its release is sent', inputsOf(entries).some((line) => line.startsWith('b 0 up @')))
    entries = await sent(page, async () => {
      await page.mouse.move(640, 400)
      await page.mouse.wheel(0, 120)
      await page.mouse.wheel(30, 0)
    })
    show('wheel 120 px down, then 30 px right', inputsOf(entries))
    expectTrue('wheel carries pixel deltas and the position', inputsOf(entries).includes('w dx=30 dy=120 @0.50039,0.50069') || (inputsOf(entries).includes('w dx=0 dy=120 @0.50039,0.50069') && inputsOf(entries).includes('w dx=30 dy=0 @0.50039,0.50069')))
    entries = await sent(page, async () => {
      await page.mouse.down({ button: 'middle' })
      await page.mouse.up({ button: 'middle' })
    })
    expect('middle button is 1', inputsOf(entries), ['b 1 down @0.50039,0.50069', 'b 1 up @0.50039,0.50069'])
    expect('no context menu, no scroll of the page', await page.evaluate(() => [window.scrollX, window.scrollY]), [0, 0])

    // ------------------------------------------------------------------ keyboard, physical
    section('keyboard, key-by-key mode (same layout on both sides)')
    expect('resolved mode', await page.getAttribute('.viewer', 'data-keyboard'), 'physical')
    await page.mouse.click(640, 400)
    entries = await sent(page, () => page.keyboard.press('KeyA'))
    show('press A', inputsOf(entries))
    expect('a key is its physical code, down then up', inputsOf(entries), ['k down KeyA mods=0', 'k up   KeyA mods=0'])
    entries = await sent(page, async () => {
      await page.keyboard.down('ControlLeft')
      await page.keyboard.press('KeyC')
      await page.keyboard.up('ControlLeft')
    })
    show('Ctrl+C', inputsOf(entries))
    expect('Ctrl+C', inputsOf(entries), ['k down ControlLeft mods=2', 'k down KeyC mods=2', 'k up   KeyC mods=2', 'k up   ControlLeft mods=0'])
    entries = await sent(page, async () => {
      await page.keyboard.down('ShiftLeft')
      await page.keyboard.down('ArrowRight')
      await page.keyboard.down('ArrowRight')
      await page.keyboard.up('ArrowRight')
      await page.keyboard.up('ShiftLeft')
    })
    show('Shift + ArrowRight held (auto-repeat)', inputsOf(entries))
    expect('auto-repeat is marked', inputsOf(entries), ['k down ShiftLeft mods=1', 'k down ArrowRight mods=1', 'k down ArrowRight repeat mods=1', 'k up   ArrowRight mods=1', 'k up   ShiftLeft mods=0'])
    entries = await sent(page, async () => {
      for (const key of ['F5', 'Tab', 'Escape', 'Backspace', 'F11']) await page.keyboard.press(key)
    })
    show('F5, Tab, Esc, Backspace, F11 (keys the browser would otherwise use)', inputsOf(entries))
    expect('browser keys reach the host', inputsOf(entries).filter((line) => line.includes('down')).map((line) => line.split(' ')[2]), ['F5', 'Tab', 'Escape', 'Backspace', 'F11'])
    expectTrue('the page did not reload or lose focus', await page.evaluate(() => document.activeElement !== null && document.activeElement.closest('.stage__capture') !== null))
    entries = await sent(page, async () => {
      await page.keyboard.down('ControlLeft')
      await page.keyboard.down('KeyV')
      await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    })
    show('window loses focus with Ctrl+V held', inputsOf(entries))
    expect('everything is released when the window loses focus', inputsOf(entries).slice(-1), ['r'])
    await page.keyboard.up('KeyV')
    await page.keyboard.up('ControlLeft')

    section('local chord (never sent as a shortcut)')
    await page.mouse.click(640, 400)
    entries = await sent(page, async () => {
      await page.keyboard.down('ControlLeft')
      await page.keyboard.down('AltLeft')
      await page.keyboard.down('ShiftLeft')
      await page.keyboard.press('KeyC')
      await page.keyboard.up('ShiftLeft')
      await page.keyboard.up('AltLeft')
      await page.keyboard.up('ControlLeft')
    })
    show('Ctrl+Alt+Shift+C', inputsOf(entries))
    expectTrue('the chat panel opened', await page.$('[data-panel="chat"]'))
    expectTrue('the letter of the chord is not sent', !inputsOf(entries).some((line) => line.includes('KeyC')))
    expectTrue('no modifier is left held on the host', (() => {
      const held = new Set()
      for (const line of inputsOf(entries)) {
        if (line === 'r') held.clear()
        else if (line.startsWith('k down')) held.add(line.split(' ')[2])
        else if (line.startsWith('k up')) held.delete(line.split(' ')[4])
      }
      return held.size === 0
    })())
    await page.close()

    // ------------------------------------------------------------------ keyboard, text
    section('keyboard, text mode (the two layouts differ)')
    page = await open(browser, origin, 'state=connected&variant=hidden&layout=diff&displays=1')
    expect('resolved mode', await page.getAttribute('.viewer', 'data-keyboard'), 'text')
    await page.mouse.click(640, 400)
    entries = await sent(page, () => page.keyboard.type('añ€'))
    show("type 'añ€'", inputsOf(entries))
    expect('characters travel as text, not as key codes', inputsOf(entries), ['x "a"', 'x "ñ"', 'x "€"'])
    entries = await sent(page, () => page.keyboard.insertText('日本語 ok'))
    show("IME / paste-like insertion of '日本語 ok'", inputsOf(entries))
    expect('inserted text is sent once', inputsOf(entries), ['x "日本語 ok"'])
    entries = await sent(page, async () => {
      await page.keyboard.press('Enter')
      await page.keyboard.press('Backspace')
      await page.keyboard.press('ArrowLeft')
    })
    show('Enter, Backspace, ArrowLeft', inputsOf(entries))
    expect('non-printing keys stay physical', inputsOf(entries).filter((line) => line.includes('down')).map((line) => line.split(' ')[2]), ['Enter', 'Backspace', 'ArrowLeft'])
    entries = await sent(page, async () => {
      await page.keyboard.down('ControlLeft')
      await page.keyboard.press('KeyZ')
      await page.keyboard.up('ControlLeft')
    })
    show('Ctrl+Z', inputsOf(entries))
    expect('shortcuts stay physical', inputsOf(entries), ['k down ControlLeft mods=2', 'k down KeyZ mods=2', 'k up   KeyZ mods=2', 'k up   ControlLeft mods=0'])
    entries = await sent(page, async () => {
      await page.keyboard.down('ShiftLeft')
      await page.keyboard.press('KeyA')
      await page.keyboard.up('ShiftLeft')
    })
    show('Shift+A', inputsOf(entries))
    expectTrue('the capital arrives as text', inputsOf(entries).includes('x "A"'))
    expect('the sink is empty afterwards', await page.evaluate(() => document.querySelector('.stage__sink').value), '')
    await page.close()

    // ------------------------------------------------------------------ permissions
    section('view only (the host does not grant control)')
    page = await open(browser, origin, 'state=connected&variant=hidden&perms=clipboard,files&displays=1')
    entries = await sent(page, async () => {
      await page.mouse.click(640, 400)
      await page.keyboard.press('KeyA')
      await page.mouse.wheel(0, 100)
    })
    show('click, key, wheel', entries.filter((entry) => entry.kind !== 'call').map((entry) => `${entry.kind} ${compact(entry.data)}`))
    expect('nothing is sent, and nothing is even offered to the connection', entries.filter((entry) => entry.kind !== 'call').length, 0)
    entries = await sent(page, () => page.evaluate(() => window.__preview.connection.fake.setPermissions({ control: true, clipboard: true, files: true })))
    await page.waitForTimeout(100)
    expectTrue('a toast announces the new permission', (await page.textContent('.toasts')).length > 0)
    process.stdout.write(`      toast: ${(await page.textContent('.toasts')).trim()}\n`)
    entries = await sent(page, () => page.keyboard.press('KeyB'))
    expect('after the host grants control, keys are sent', inputsOf(entries), ['k down KeyB mods=0', 'k up   KeyB mods=0'])
    entries = await sent(page, async () => {
      await page.keyboard.down('KeyQ')
      await page.evaluate(() => window.__preview.connection.fake.setPermissions({ control: false, clipboard: true, files: true }))
      await page.waitForTimeout(60)
      await page.keyboard.up('KeyQ')
      await page.keyboard.press('KeyW')
    })
    show('control revoked while Q is held', entries.filter((entry) => entry.kind !== 'call').map((entry) => `${entry.kind} ${compact(entry.data)}`))
    expect('after the revocation nothing more is offered to the connection', entries.filter((entry) => entry.kind !== 'call').map((entry) => `${entry.kind} ${compact(entry.data)}`), ['input k down KeyQ mods=0'])
    await page.close()

    // ------------------------------------------------------------------ fit modes
    section('fit modes')
    page = await open(browser, origin, 'state=connected&variant=hidden&fit=fill&displays=1')
    entries = await sent(page, () => page.mouse.move(0, 0))
    expect('fill: the corner of the window is the corner of the screen', inputsOf(entries), ['m @0.00039,0.00063'])
    await page.close()
    page = await open(browser, origin, 'state=connected&variant=hidden&fit=original&displays=1')
    entries = await sent(page, () => page.mouse.move(100, 200))
    show('original size, move to (100,200)', inputsOf(entries))
    expect('original: one remote pixel per window pixel', inputsOf(entries), [`m @${(100.5 / 1920).toFixed(5)},${(200.5 / 1080).toFixed(5)}`])
    expect('host pixel for (100,200)', [Math.floor((100.5 / 1920) * 1920), Math.floor((200.5 / 1080) * 1080)], [100, 200])
    await page.close()

    // ------------------------------------------------------------------ toolbar and fullscreen
    section('toolbar auto-hide and fullscreen')
    page = await open(browser, origin, 'state=connected&layout=same')
    await page.mouse.move(640, 500)
    expect('shown at the start', await page.getAttribute('.viewer', 'data-toolbar'), 'shown')
    await page.waitForTimeout(2900)
    expect('hidden after 2.5 s without use', await page.getAttribute('.viewer', 'data-toolbar'), 'hidden')
    await page.mouse.move(640, 2)
    await page.waitForTimeout(100)
    expect('back when the pointer touches the top edge', await page.getAttribute('.viewer', 'data-toolbar'), 'shown')
    await page.mouse.move(640, 28)
    await page.waitForTimeout(2900)
    expect('stays while the pointer is on it', await page.getAttribute('.viewer', 'data-toolbar'), 'shown')
    await page.click('[data-tb="fullscreen"]')
    await page.waitForTimeout(400)
    const fullscreen = await page.evaluate(() => ({ element: document.fullscreenElement ? document.fullscreenElement.className : null, lock: window.__lock }))
    process.stdout.write(`      fullscreen element: ${fullscreen.element}; keyboard API calls: ${JSON.stringify(fullscreen.lock)}\n`)
    expect('the viewer root is fullscreen', fullscreen.element, 'viewer')
    expectTrue('keyboard.lock() was called after entering fullscreen', fullscreen.lock.includes('lock()'))
    await page.evaluate(() => document.exitFullscreen())
    await page.waitForTimeout(300)
    expectTrue('keyboard.unlock() on leaving fullscreen', (await page.evaluate(() => window.__lock)).includes('unlock()'))
    await page.close()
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
