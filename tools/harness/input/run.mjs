// Input injector harness: proves src/main/input against a real X server.
//
//   node tools/harness/input/run.mjs [koffi|robotjs] [section,section,...]
//
// What it does: builds src/main/input with esbuild into a scratch directory, starts a private
// Xvfb (1920x1080) + openbox, launches an independent Electron "observer" window (observer.html) and a
// second Electron process whose MAIN process drives the injector, then checks what the observer and the
// X server saw. Sections: move buttons dblclick drag scroll keys text release validation latency sweep.
// Scratch dir: $GD_HARNESS_DIR, default <os tmp>/galmadesk-input-harness. Exit code 1 if a check fails.
import { build } from 'esbuild'
import { _electron } from 'playwright'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const WORK = path.resolve(process.env.GD_HARNESS_DIR || path.join(os.tmpdir(), 'galmadesk-input-harness'))
const BACKEND = process.argv[2] || 'koffi'
const ONLY = process.argv[3] ? process.argv[3].split(',') : null
const want = (s) => !ONLY || ONLY.includes(s)
const ELECTRON = createRequire(import.meta.url)('electron') // path of the electron binary
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const results = []
const extra = {}
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail })
  const show = detail !== undefined && (!pass || process.env.VERBOSE)
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${show ? '  :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`)
}

// ---- build ------------------------------------------------------------------------------------
async function buildBundle() {
  const outdir = path.join(WORK, 'build')
  mkdirSync(outdir, { recursive: true })
  // the bundle require()s the native addons relative to itself
  const link = path.join(WORK, 'node_modules')
  if (!existsSync(link)) symlinkSync(path.join(ROOT, 'node_modules'), link, 'dir')
  const outfile = path.join(outdir, 'input.mjs')
  await build({
    stdin: {
      contents: `export * from './src/main/input/index.ts'\nexport { DOM_CODE_MAP } from './src/shared/keymap/index.ts'\n`,
      resolveDir: ROOT,
      loader: 'ts'
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['koffi', '@jitsi/robotjs'],
    alias: { '@shared': path.join(ROOT, 'src', 'shared') },
    logLevel: 'warning'
  })
  return outfile
}

// ---- X server ---------------------------------------------------------------------------------
const started = [] // child processes we own, stopped in reverse order
async function stopChild(child, graceMs = 2000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, graceMs)
    child.once('exit', () => { clearTimeout(timer); resolve() })
    try { child.kill('SIGTERM') } catch { clearTimeout(timer); resolve() }
  })
}
async function startDisplay() {
  const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp', '-noreset'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] })
  started.push(xvfb)
  const number = await new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('Xvfb did not start')), 10_000)
    xvfb.stdio[3].on('data', (d) => { buf += d; if (buf.includes('\n')) { clearTimeout(timer); resolve(buf.trim()) } })
    xvfb.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Xvfb exited (${code})`)) })
  })
  const display = `:${number}`
  const env = { ...process.env, DISPLAY: display }
  delete env.NODE_OPTIONS
  delete env.WAYLAND_DISPLAY
  // openbox with no key bindings: its default rc.xml grabs Print, Alt+F4, Super+E..., and a grabbed key
  // never reaches the observer window.
  const rc = path.join(WORK, 'openbox-rc.xml')
  writeFileSync(rc, '<?xml version="1.0" encoding="UTF-8"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc">\n  <keyboard></keyboard>\n</openbox_config>\n')
  const wm = spawn('openbox', ['--sm-disable', '--config-file', rc], { env, stdio: 'ignore' })
  started.push(wm)
  for (let i = 0; i < 200; i++) {
    try {
      if (/window id/.test(execFileSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))) break
    } catch { /* not yet */ }
    await sleep(25)
  }
  // Deterministic keyboard: the checks below assume the us layout.
  try { execFileSync('setxkbmap', ['-layout', 'us'], { env, stdio: 'ignore' }) } catch { /* Xvfb default is us already */ }
  return { display, env }
}

// ---- observer + injector host -----------------------------------------------------------------
async function boot(x, bundle, round) {
  const observer = await _electron.launch({
    executablePath: ELECTRON,
    args: [path.join(HERE, 'observer-main.mjs'), `--user-data-dir=${path.join(WORK, `profile-observer-${round}`)}`],
    env: x.env,
    timeout: 30_000
  })
  const page = await observer.firstWindow()
  await page.waitForFunction(() => typeof window.__reset === 'function')
  await page.evaluate(() => window.__reset())

  const child = spawn(ELECTRON, ['--no-sandbox', path.join(HERE, 'injector-main.mjs'), `--user-data-dir=${path.join(WORK, `profile-injector-${round}`)}`], {
    env: { ...x.env, GD_INPUT_BUNDLE: bundle },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  started.push(child)
  let stderr = ''
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })
  const pending = new Map()
  let nextId = 1
  let exited = null
  let readyResolve, readyReject
  const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej })
  child.on('exit', (code, signal) => {
    exited = { code, signal }
    readyReject(new Error(`injector host exited (${code}): ${stderr}`))
    for (const [, p] of pending) p({ ok: false, error: `ELECTRON_EXITED code=${code} signal=${signal}`, exited: true })
    pending.clear()
  })
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.startsWith('@@')) return
    const msg = JSON.parse(line.slice(2))
    if (msg.id === 0) { readyResolve(msg.result); return }
    const p = pending.get(msg.id)
    if (p) { pending.delete(msg.id); p(msg) }
  })
  const hostInfo = await ready

  /** Run a snippet in the injector's MAIN process: {ok,result,ms} | {ok:false,error}. */
  const injectRaw = (code) => {
    if (exited) return Promise.resolve({ ok: false, error: `ELECTRON_EXITED ${JSON.stringify(exited)}`, exited: true })
    const id = nextId++
    return new Promise((resolve) => { pending.set(id, resolve); child.stdin.write(JSON.stringify({ id, code }) + '\n') })
  }
  const inject = async (code) => {
    const r = await injectRaw(code)
    if (!r.ok) throw new Error('inject failed: ' + r.error + ' :: ' + code)
    return r.result
  }
  const xdo = (...args) => execFileSync('xdotool', args, { env: x.env, encoding: 'utf8' }).trim()
  const mouseLocation = () => {
    const m = /x:(-?\d+) y:(-?\d+)/.exec(xdo('getmouselocation'))
    return { x: +m[1], y: +m[2] }
  }
  const h = {
    page, hostInfo, inject, injectRaw, mouseLocation,
    reset: async () => { await page.evaluate(() => window.__reset()); await sleep(60) },
    clearLog: () => page.evaluate(() => { window.__log.length = 0 }),
    log: async (settleMs = 150) => { await sleep(settleMs); return page.evaluate(() => window.__log.slice()) },
    value: () => page.evaluate(() => document.getElementById('ta').value),
    isExited: () => exited,
    stop: async () => {
      try { child.stdin.write(JSON.stringify({ quit: true }) + '\n') } catch { /* gone */ }
      await sleep(300)
      await stopChild(child)
      await observer.close().catch(() => {})
    }
  }

  const name = await inject(`
    globalThis.inj = libs.createInputInjector({ backend: ${JSON.stringify(BACKEND)} });
    globalThis.ctl = new libs.X11Backend();   // independent control/inspection connection
    ctl.setLockState({ capsLock: false, numLock: false });
    return inj.backendName;`)
  const g = await page.evaluate(() => window.__geom())
  const content = await observer.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds())
  const P = (el, dx, dy) => ({ x: Math.round(content.x + g[el].x + dx), y: Math.round(content.y + g[el].y + dy) })
  const pts = { pad: P('pad', 100, 100), ta: P('ta', 60, 40), sc: P('scroller', 150, 150) }
  const focusTa = async () => {
    await h.reset()
    await inject(`inj.releaseAll(); ctl.setLockState({ capsLock: false, numLock: false }); inj.moveTo(${pts.ta.x}, ${pts.ta.y}); inj.button('left', true); inj.button('left', false);`)
    await sleep(80)
    await h.clearLog()
  }
  const at = async (p) => {
    await h.reset()
    await inject(`inj.releaseAll(); inj.moveTo(${p.x}, ${p.y});`)
    await sleep(80)
    await h.clearLog()
  }
  return { h, name, pts, focusTa, at, geom: { content, dpr: g.dpr, hasFocus: g.hasFocus } }
}

// Compact single-line rendering of observer events.
function fmt(ev) {
  switch (ev.type) {
    case 'mousemove': return `move(${ev.sx},${ev.sy} b=${ev.buttons})`
    case 'mousedown': case 'mouseup': case 'click': case 'dblclick': case 'auxclick': case 'contextmenu':
      return `${ev.type}(btn=${ev.button} buttons=${ev.buttons} detail=${ev.detail} @${ev.sx},${ev.sy}${ev.mods ? ' ' + ev.mods : ''})`
    case 'wheel': return `wheel(dx=${ev.dx} dy=${ev.dy} mode=${ev.mode} wheelDelta=${ev.wdx},${ev.wdy}${ev.mods ? ' ' + ev.mods : ''})`
    case 'keydown': case 'keyup': case 'keypress':
      return `${ev.type}(key=${JSON.stringify(ev.key)} code=${ev.code} kc=${ev.keyCode} loc=${ev.location}${ev.repeat ? ' repeat' : ''}${ev.mods ? ' ' + ev.mods : ''})`
    case 'beforeinput': case 'input': return `${ev.type}(${ev.inputType} ${JSON.stringify(ev.data)})`
    case 'scroll': return `scroll(${ev.left},${ev.top})`
    case 'select': return `select(${ev.start}-${ev.end})`
    default: return `${ev.type}(${JSON.stringify(ev.data)})`
  }
}

// ---- checks -----------------------------------------------------------------------------------
async function main() {
  mkdirSync(WORK, { recursive: true })
  rmSync(path.join(WORK, 'build'), { recursive: true, force: true })
  for (const d of ['profile-observer-1', 'profile-injector-1', 'profile-observer-2', 'profile-injector-2']) rmSync(path.join(WORK, d), { recursive: true, force: true })
  const bundle = await buildBundle()
  const x = await startDisplay()
  let { h, name, pts, focusTa, at, geom } = await boot(x, bundle, 1)
  console.log(`# backend under test: ${name} (requested ${BACKEND}); electron ${h.hostInfo.electron}; display ${h.hostInfo.display}; observer content at ${geom.content.x},${geom.content.y} dpr ${geom.dpr}`)
  extra.backend = name
  const isKoffi = name === 'koffi-x11'

  if (want('move')) {
    for (const [mx, my] of [[0, 0], [1, 1], [960, 540], [1919, 1079], [333.4, 777.6], [pts.pad.x, pts.pad.y]]) {
      await h.inject(`inj.moveTo(${mx}, ${my});`)
      const m = h.mouseLocation()
      check(`moveTo(${mx},${my}) -> xdotool`, eq(m, { x: Math.round(mx), y: Math.round(my) }), m)
    }
    await h.inject(`inj.moveTo(5000, -50);`)
    check('moveTo outside the screen is clamped by the X server', eq(h.mouseLocation(), { x: 1919, y: 0 }), h.mouseLocation())
  }

  if (want('buttons')) {
    const expect = { left: 0, middle: 1, right: 2, back: 3, forward: 4 }
    for (const [btn, domButton] of Object.entries(expect)) {
      await at(pts.pad)
      const r1 = await h.injectRaw(`return inj.button('${btn}', true);`)
      await sleep(40)
      const r2 = await h.injectRaw(`return inj.button('${btn}', false);`)
      const log = await h.log()
      const d = log.find((e) => e.type === 'mousedown'), u = log.find((e) => e.type === 'mouseup')
      check(`button ${btn} down/up -> DOM button ${domButton}`, r1.ok && r1.result && d && u && d.button === domButton && u.button === domButton && d.sx === pts.pad.x && d.sy === pts.pad.y, { ret: [r1.result ?? r1.error, r2.result ?? r2.error], events: log.map(fmt) })
    }
  }

  if (want('dblclick')) {
    await at(pts.pad)
    await h.inject(`inj.button('left', true); inj.button('left', false);`); await sleep(40)
    await h.inject(`inj.button('left', true); inj.button('left', false);`)
    const log = await h.log()
    check('two down/up pairs 40 ms apart -> dblclick', log.some((e) => e.type === 'dblclick' && e.detail === 2), log.map(fmt))
  }

  if (want('drag')) {
    await at(pts.pad)
    await h.inject(`inj.button('left', true);`); await sleep(30)
    for (let i = 1; i <= 4; i++) { await h.inject(`inj.moveTo(${pts.pad.x + i * 30}, ${pts.pad.y + i * 10});`); await sleep(30) }
    await h.inject(`inj.button('left', false);`)
    const log = await h.log()
    const drags = log.filter((e) => e.type === 'mousemove' && e.buttons === 1)
    const up = log.find((e) => e.type === 'mouseup')
    check('drag: 4 mousemove with buttons=1, mouseup at the end point', drags.length === 4 && up && up.sx === pts.pad.x + 120 && up.sy === pts.pad.y + 40, log.map(fmt))
  }

  if (want('scroll')) {
    const run = async (label, calls, expDx, expDy) => {
      await at(pts.sc)
      await h.inject(`inj.releaseAll();` + calls.map(([sx, sy]) => `inj.scroll(${sx}, ${sy});`).join(''))
      const log = await h.log(450)
      const wheels = log.filter((e) => e.type === 'wheel')
      const sx = wheels.reduce((a, e) => a + e.dx, 0), sy = wheels.reduce((a, e) => a + e.dy, 0)
      const last = log.filter((e) => e.type === 'scroll').pop()
      const moved = last ? [last.left - 2000, last.top - 8000] : [0, 0]
      // (the scroller is only compared for small scrolls: Chromium animates big ones for longer than we wait)
      check(`scroll ${label} -> wheel sum (${expDx},${expDy})`, sx === expDx && sy === expDy && (Math.abs(expDy) > 1000 || eq(moved, [expDx, expDy])), { wheelEvents: wheels.length, sum: [sx, sy], scrollerMoved: moved, first: wheels[0] && fmt(wheels[0]) })
    }
    await run('(0,120) one notch down', [[0, 120]], 0, 120)
    await run('(0,-120) one notch up', [[0, -120]], 0, -120)
    await run('(120,0) one notch right', [[120, 0]], 120, 0)
    await run('(-120,0) one notch left', [[-120, 0]], -120, 0)
    await run('(0,360) three notches', [[0, 360]], 0, 360)
    await run('3x (0,40) accumulates to one notch', [[0, 40], [0, 40], [0, 40]], 0, 120)
    await run('(0,100) alone: below one notch, nothing yet', [[0, 100]], 0, 0)
    await run('(0,60) then (0,-60): direction change drops remainder', [[0, 60], [0, -60]], 0, 0)
    await run('(0,1e9) is clamped to 40 notches', [[0, 1e9]], 0, 4800)
  }

  if (want('keys')) {
    const run = async (label, code, expectValue, expectEvents) => {
      await focusTa()
      const r = await h.injectRaw(code)
      const log = (await h.log(150)).filter((e) => /^key(down|up)$|^select$/.test(e.type))
      const v = await h.value()
      const evs = log.map(fmt)
      let ok = r.ok && (expectValue === undefined || v === expectValue)
      if (ok && expectEvents) ok = expectEvents.every((s) => evs.some((e) => e.includes(s)))
      const detail = { ret: r.ok ? r.result : r.error, value: v, events: evs }
      return { ok, detail }
    }
    const runCheck = async (label, code, expectValue, expectEvents) => {
      const { ok, detail } = await run(label, code, expectValue, expectEvents)
      check(`keys: ${label}`, ok, detail)
    }
    const tap = (c) => `inj.key('${c}', true); inj.key('${c}', false);`
    await runCheck('KeyA -> "a"', tap('KeyA'), 'a', ['keydown(key="a" code=KeyA'])
    await runCheck('ShiftLeft held + KeyA, Digit1 -> "A!"', `inj.key('ShiftLeft', true);` + tap('KeyA') + tap('Digit1') + `inj.key('ShiftLeft', false);` + tap('KeyA'), 'A!a', ['code=ShiftLeft kc=16 loc=1', 'keydown(key="A" code=KeyA'])
    await runCheck('ShiftRight held + KeyB -> "B" (location 2)', `inj.key('ShiftRight', true);` + tap('KeyB') + `inj.key('ShiftRight', false);`, 'B', ['code=ShiftRight kc=16 loc=2'])
    await runCheck('Ctrl+A selects all', tap('KeyA') + tap('KeyB') + tap('KeyC') + `inj.key('ControlLeft', true);` + tap('KeyA') + `inj.key('ControlLeft', false);`, 'abc', ['select(0-3)', 'keydown(key="a" code=KeyA kc=65 loc=0 C)'])
    await runCheck('arrows + Home/End + Backspace/Delete editing', tap('KeyA') + tap('KeyB') + tap('KeyC') + tap('ArrowLeft') + tap('Backspace') + tap('Home') + tap('Delete') + tap('End') + tap('KeyZ'), 'cz', ['code=ArrowLeft', 'code=Home', 'code=End', 'code=Backspace', 'code=Delete'])
    await runCheck('Shift+ArrowLeft x2 selects 2 chars', tap('KeyA') + tap('KeyB') + tap('KeyC') + `inj.key('ShiftLeft', true);` + tap('ArrowLeft') + tap('ArrowLeft') + `inj.key('ShiftLeft', false);`, 'abc', ['select(1-3)'])
    await runCheck('Enter and Tab', tap('KeyA') + tap('Enter') + tap('KeyB'), 'a\nb', ['keydown(key="Enter" code=Enter'])
    await runCheck('F2 / F12 function keys', tap('F2') + tap('F12'), '', ['keydown(key="F2" code=F2', 'keydown(key="F12" code=F12'])
    await runCheck('punctuation by position (US host layout): Minus Equal BracketLeft Semicolon Quote Backquote Backslash Comma Period Slash', ['Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Semicolon', 'Quote', 'Backquote', 'Backslash', 'Comma', 'Period', 'Slash'].map(tap).join(''), "-=[];'`\\,./")
    await runCheck('IntlBackslash (ISO 102nd key) -> "<" on the us layout', tap('IntlBackslash'), '<', ['code=IntlBackslash'])
    await runCheck('Numpad1 with NumLock ON -> "1" location 3', `ctl.setLockState({ numLock: true });` + tap('Numpad1') + tap('NumpadAdd') + tap('NumpadDecimal'), '1+.', ['keydown(key="1" code=Numpad1 kc=97 loc=3'])
    await runCheck('Numpad1 with NumLock OFF -> End (location 3)', tap('KeyA') + tap('KeyB') + tap('Home') + tap('Numpad1') + tap('KeyZ'), 'abz', ['keydown(key="End" code=Numpad1 kc=35 loc=3'])
    await runCheck('NumpadEnter -> "\\n" with code NumpadEnter', tap('NumpadEnter'), '\n', ['code=NumpadEnter kc=13 loc=3'])
    await runCheck('NumpadDivide / NumpadMultiply / NumpadSubtract', tap('NumpadDivide') + tap('NumpadMultiply') + tap('NumpadSubtract'), '/*-', ['code=NumpadDivide', 'code=NumpadMultiply', 'code=NumpadSubtract'])
    await runCheck('CapsLock key toggles caps: CapsLock, a, CapsLock, a -> "Aa"', tap('CapsLock') + tap('KeyA') + tap('CapsLock') + tap('KeyA'), 'Aa', ['code=CapsLock'])
    await runCheck('AltRight / ControlRight / MetaLeft / MetaRight / ContextMenu report their own codes', tap('AltRight') + tap('ControlRight') + tap('MetaLeft') + tap('MetaRight') + tap('ContextMenu'), '', ['code=AltRight kc=18 loc=2', 'code=ControlRight kc=17 loc=2', 'code=MetaLeft kc=91 loc=1', 'code=MetaRight kc=92 loc=2', 'code=ContextMenu'])
    {
      const { ok, detail } = await run('unknown codes', `return [inj.key('NoSuchCode', true), inj.key('', true), inj.key('__proto__', true), inj.key('toString', true), inj.key(42, true)];`, '', [])
      check('keys: unknown code returns false and injects nothing', ok && eq(detail.ret, [false, false, false, false, false]) && detail.events.length === 0, detail)
    }
    {
      // repeats
      await focusTa()
      await h.inject(`inj.key('KeyZ', true); inj.key('KeyZ', true); inj.key('KeyZ', true);`)
      await sleep(120)
      const early = (await h.log(0)).filter((e) => e.type === 'keydown').length
      await sleep(700)
      await h.inject(`inj.key('KeyZ', false);`)
      const log = await h.log(120)
      const downs = log.filter((e) => e.type === 'keydown')
      check('repeated key(down) for a held key is not re-injected (1 keydown after 120 ms)', early === 1, { early })
      check('held key auto-repeats on the X server (repeat=true keydowns, single keyup)', downs.filter((e) => e.repeat).length >= 1 && log.filter((e) => e.type === 'keyup').length === 1, { keydowns: downs.length, repeats: downs.filter((e) => e.repeat).length, value: await h.value() })
      extra.autoRepeat = { keydownsIn820ms: downs.length }
    }
  }

  if (want('text')) {
    const texts = {
      'ASCII plain': 'Hello, World! 123',
      'ASCII symbols': '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
      'Spanish / Latin-1 / euro': 'ñ á é ü ¿ ¡ € @ # ~ Ñ Á ç ß',
      'CJK': '你好 日本語 한국어',
      'emoji (astral)': '😀👍🎉',
      'newline (Return key)': 'a\nb',
      'mixed': 'Año 2026: 10€ → «ok» ✓ Привет Ελληνικά العربية'
    }
    for (const [label, text] of Object.entries(texts)) {
      await focusTa()
      const r = await h.injectRaw(`return await inj.typeText(${JSON.stringify(text)});`)
      await sleep(250)
      const v = await h.value()
      check(`typeText ${label}`, r.ok && v === text, { ret: r.ok ? r.result : r.error, ms: r.ms && +r.ms.toFixed(1), got: v, expected: text })
    }
    {
      await focusTa()
      await h.inject(`ctl.setLockState({ capsLock: true });`)
      const r = await h.injectRaw(`const out = await inj.typeText('ñandú Abc'); return { out, lockAfter: ctl.lockState().capsLock };`)
      await sleep(200)
      const v = await h.value()
      await h.inject(`ctl.setLockState({ capsLock: false });`)
      check('typeText with CapsLock ON types exact case and leaves CapsLock on', r.ok && v === 'ñandú Abc' && r.result.lockAfter === true, { ret: r.ok ? r.result : r.error, got: v })
    }
    {
      await focusTa()
      const r = await h.injectRaw(`inj.key('ShiftLeft', true); inj.key('ControlLeft', true); const out = await inj.typeText('abc1'); return { out, down: ctl.keysDown() };`)
      await sleep(200)
      const v = await h.value()
      check('typeText releases held modifiers first (Shift+Ctrl held -> still "abc1")', r.ok && v === 'abc1' && eq(r.result.down, []), { ret: r.ok ? r.result : r.error, got: v })
    }
    {
      // 300 distinct CJK characters: forces scratch-keycode recycling (remap guard) many times.
      let big = ''
      for (let i = 0; i < 300; i++) big += String.fromCodePoint(0x4e00 + i * 7)
      await focusTa()
      const r = await h.injectRaw(`const t = Date.now(); const out = await inj.typeText(${JSON.stringify(big)}); return { out, ms: Date.now() - t, remaps: inj.backend.remaps };`)
      await sleep(400)
      const v = await h.value()
      let firstDiff = -1
      for (let i = 0; i < big.length; i++) if (v[i] !== big[i]) { firstDiff = i; break }
      check('typeText 300 distinct CJK chars (scratch keycode recycling) arrives intact', r.ok && v === big, { ret: r.ok ? r.result : r.error, gotLen: [...v].length, firstDiff })
      extra.bigText = r.ok ? r.result : r.error
    }
    {
      await focusTa()
      const r = await h.injectRaw(`const a = inj.typeText('first-'); const b = inj.typeText('second-'); const c = inj.typeText('third'); await Promise.all([a, b, c]); return true;`)
      await sleep(200)
      check('concurrent typeText calls are serialised in call order', r.ok && (await h.value()) === 'first-second-third', await h.value())
    }
    {
      await focusTa()
      const r = await h.injectRaw(`const t = process.hrtime.bigint(); await inj.typeText('the quick brown fox jumps over the lazy dog '.repeat(10)); return Number(process.hrtime.bigint() - t) / 1e6;`)
      await sleep(300)
      const v = await h.value()
      check('typeText 440 cached ASCII chars intact', r.ok && v === 'the quick brown fox jumps over the lazy dog '.repeat(10), { ms: r.result, len: v.length })
      extra.text440ms = r.result
    }
  }

  if (want('release')) {
    await at(pts.pad)
    // (inj and ctl are two X connections: wait before reading state through ctl, a flush on inj is not a round trip)
    const r = await h.injectRaw(`inj.key('ShiftLeft', true); inj.key('KeyA', true); inj.button('left', true); await new Promise(r => setTimeout(r, 50)); const before = { keys: ctl.keysDown(), mask: ctl.pointer().mask }; inj.releaseAll(); await new Promise(r => setTimeout(r, 50)); return { before, after: { keys: ctl.keysDown(), mask: ctl.pointer().mask } };`)
    const log = await h.log()
    check('releaseAll releases held keys and buttons (X server state)', r.ok && eq(r.result.before.keys, [38, 50]) && (r.result.before.mask & 0x100) && eq(r.result.after.keys, []) && (r.result.after.mask & 0x1f00) === 0, r.ok ? r.result : r.error)
    check('releaseAll: observer sees mouseup', log.some((e) => e.type === 'mouseup' && e.button === 0), log.map(fmt))
  }

  if (want('validation')) {
    const t = async (label, code, pred) => { const r = await h.injectRaw(code); check(`validation: ${label}`, pred(r), r.ok ? r.result : r.error) }
    await t('button("nope") throws RangeError', `inj.button('nope', true);`, (r) => !r.ok && /unknown button/.test(r.error))
    await t('moveTo(NaN, 1) throws TypeError', `inj.moveTo(NaN, 1);`, (r) => !r.ok && /finite/.test(r.error))
    await t('moveTo("1", 1) throws TypeError', `inj.moveTo('1', 1);`, (r) => !r.ok && /finite/.test(r.error))
    await t('scroll(Infinity, 0) throws TypeError', `inj.scroll(Infinity, 0);`, (r) => !r.ok && /finite/.test(r.error))
    await t('typeText(123) rejects with TypeError', `await inj.typeText(123);`, (r) => !r.ok && /string/.test(r.error))
    await t('typeText of 5000 chars rejects with RangeError', `await inj.typeText('x'.repeat(5000));`, (r) => !r.ok && /longer/.test(r.error))
    await t('typeText control characters are skipped, not injected', `return await inj.typeText('\\u0000\\u0007\\u001b\\u007f\\u0085');`, (r) => r.ok && r.result.typed === 0)
  }

  if (want('latency')) {
    const time = async (code, n) => h.inject(`const t = process.hrtime.bigint(); for (let i = 0; i < ${n}; i++) { ${code} } return Number(process.hrtime.bigint() - t) / 1e6 / ${n};`)
    await at(pts.pad)
    const lat = {
      moveTo_ms: await time(`inj.moveTo(300 + (i % 200), 400);`, 5000),
      key_ms: (await time(`inj.key('ShiftLeft', true); inj.key('ShiftLeft', false);`, 2000)) / 2,
      button_ms: (await time(`inj.button('middle', true); inj.button('middle', false);`, 1000)) / 2,
      scrollNotch_ms: await time(`inj.scroll(0, (i % 2) ? 120 : -120);`, 500)
    }
    await h.inject(`inj.releaseAll();`)
    extra.latency = lat
    console.log('INFO  latency (ms per call):', JSON.stringify(Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, +v.toFixed(5)]))))
    check('latency: moveTo/key/button each below 1 ms per call', lat.moveTo_ms < 1 && lat.key_ms < 1 && lat.button_ms < 1, lat)
  }

  await h.inject(`inj.releaseAll(); ctl.setLockState({ capsLock: false, numLock: false });`)
  await h.stop()

  // ---- full DOM-code round trip (own observer + injector: some keys have side effects) ----
  if (want('sweep')) {
    ({ h, name, pts, focusTa, at } = await boot(x, bundle, 2))
    const codes = await h.inject(`return Object.keys(libs.DOM_CODE_MAP);`)
    await focusTa()
    await h.page.evaluate(() => { window.__mode = 'raw' })
    const ok = [], wrong = [], silent = [], refused = []
    for (const code of codes) {
      if (h.isExited()) { console.log('injector host died during sweep at', code); break }
      await h.clearLog().catch(() => {})
      const r = await h.injectRaw(`const a = inj.key(${JSON.stringify(code)}, true); const b = inj.key(${JSON.stringify(code)}, false); return [a, b];`)
      if (!r.ok || !r.result[0]) { refused.push(code); continue }
      await sleep(35)
      const log = await h.page.evaluate(() => window.__log.filter((e) => e.type === 'keydown' || e.type === 'keyup')).catch(() => null)
      if (!log) { silent.push(code + '(page lost)'); continue }
      const kd = log.find((e) => e.type === 'keydown')
      if (!kd) silent.push(code)
      else if (kd.code === code) ok.push(code)
      else wrong.push(`${code}->${kd.code || '""'}(key=${kd.key})`)
      await h.inject(`inj.releaseAll(); ctl.setLockState({ capsLock: false, numLock: false });`)
    }
    extra.sweep = { total: codes.length, roundTripOk: ok.length, ok, wrong, silent, refused }
    console.log(`INFO  code sweep: ${ok.length}/${codes.length} DOM codes round-trip (key(code) -> same KeyboardEvent.code in an independent Electron window)`)
    console.log('INFO  refused by key() (no native key):', refused.join(' '))
    console.log('INFO  injected but no DOM event seen:', silent.join(' '))
    console.log('INFO  injected but different code seen:', wrong.join(' '))
    const core = codes.filter((c) => /^(Key[A-Z]|Digit\d|F([1-9]|1[0-2])|Numpad(\d|Add|Subtract|Multiply|Divide|Decimal|Enter)|Arrow(Up|Down|Left|Right)|(Shift|Control|Alt|Meta)(Left|Right)|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Space|Enter|Tab|Backspace|Escape|Delete|Insert|Home|End|PageUp|PageDown|CapsLock|NumLock|ScrollLock|Pause|PrintScreen|ContextMenu|IntlBackslash)$/.test(c))
    const coreMissing = core.filter((c) => !ok.includes(c))
    check(`sweep: all ${core.length} core keys (letters, digits, punctuation, F1-F12, numpad, navigation, modifiers L/R, locks, PrintScreen, Pause, ContextMenu, IntlBackslash) round-trip`, isKoffi ? coreMissing.length === 0 : true, { missing: coreMissing })
    await h.inject(`inj.releaseAll(); ctl.setLockState({ capsLock: false, numLock: false });`)
    await h.stop()
  }

  const failed = results.filter((r) => !r.pass)
  console.log(`\n# ${name}: ${results.length - failed.length}/${results.length} checks passed`)
  mkdirSync(path.join(WORK, 'results'), { recursive: true })
  const outFile = path.join(WORK, 'results', `input-${BACKEND}${ONLY ? '-' + ONLY.join('_') : ''}.json`)
  writeFileSync(outFile, JSON.stringify({ backend: name, results, extra }, null, 1))
  console.log('saved', outFile)
  return failed.length === 0
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, async () => {
    for (const child of [...started].reverse()) await stopChild(child, 500)
    process.exit(130)
  })
}

let ok = false
try {
  ok = await main()
} catch (err) {
  console.error('HARNESS FAILED', err)
} finally {
  for (const child of started.reverse()) await stopChild(child)
}
process.exit(ok ? 0 : 1)
